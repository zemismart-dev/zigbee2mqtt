// Zemismart ZMZ607. All six keys report through the same EF00 server on EP1.
import {access, presets as e} from 'zigbee-herdsman-converters/lib/exposes';
import {logger} from 'zigbee-herdsman-converters/lib/logger';
import * as tuya from 'zigbee-herdsman-converters/lib/tuya';
import {hasAlreadyProcessedMessage} from 'zigbee-herdsman-converters/lib/utils';

const manufacturerName = '_TZE28C1000000_np51asaa';
const relays = [1, 2, 3, 4];
const keys = [...relays, 5, 6];
const {raw, bool, number, enum: enumeration} = tuya.dataTypes;
const send = {
    [raw]: tuya.sendDataPointRaw,
    [bool]: tuya.sendDataPointBool,
    [number]: tuya.sendDataPointValue,
    [enumeration]: tuya.sendDataPointEnum,
};
const powerOn = ['off', 'on', 'memory'];
const endpoints = {default: 1, l1: 1, l2: 1, l3: 1, l4: 1};
const controls = {};
const settings = [];
const fields = new Map();
const toZigbee = [];
const sessions = new Map();
const utf8 = new TextDecoder('utf-8', {fatal: true});

function panel(device) {
    return device?.modelID === 'TS0601' && device.manufacturerName === manufacturerName &&
        device.getEndpoint?.(1)?.supportsInputCluster(0xef00);
}

function runtime(device) {
    const id = device.ieeeAddr;
    if (!sessions.has(id)) {
        sessions.set(id, {values: new Map(), changing: new Set(), writing: new Set(), expected: new Map(), resuming: new Map()});
    }
    return sessions.get(id);
}

function visibleMode(s, ch) {
    const mode = s.values.get(17 + ch);
    return mode === 0 && !s.values.has(23 + ch) ? undefined : mode;
}

const ready = (s, ch) => visibleMode(s, ch) !== undefined;
const needsQuery = s => s.expected.size || relays.some(ch => !ready(s, ch) && !s.resuming.get(ch));

// This panel answers full queries about 30 s apart. Only a burst of mode
// reports followed by relay data counts, never a query with no response.
const snapshotInterval = 30750;
const snapshotHeader = 5500;
const mergeDelay = 450;
const recoveryOffsets = [12500, 33500];

function queryState(device) {
    const s = runtime(device);
    s.query = {at: Date.now(), modes: new Set(), changed: new Set()};
    return device.getEndpoint(1).command('manuSpecificTuya', 'dataQuery', {}, {disableDefaultResponse: true});
}

function observeSnapshot(s, dp) {
    const q = s.query;
    if (!q || q.confirmed || Date.now() - q.at > snapshotHeader) return;
    if (dp >= 18 && dp <= 21) q.modes.add(dp);
    if (dp >= 24 && dp <= 27 && q.modes.size >= 2) {
        q.confirmed = true;
        s.lastSnapshot = q.at;
    }
}

function resumeRelay(s, ch) {
    const now = Date.now();
    const due = now + mergeDelay;
    // Group consecutive changes before sending one query for the whole panel.
    for (const other of s.resuming.values()) {
        if (other?.attempt === 0) other.due = Math.min(due, other.start + 1500);
    }
    s.resuming.set(ch, {start: now, attempt: 0, due});
}

function nextRead(s, check) {
    if (!check || !Number.isFinite(check.due)) return Infinity;
    return Math.max(check.due, (s.lastSnapshot ?? -Infinity) + snapshotInterval);
}

function snapshotBusyUntil(s) {
    return s.query && (s.query.modes.size || s.query.changed.size) ? s.query.at + snapshotHeader : 0;
}

// A full query produces 39 separate reports. Coalesce missing replies and never replay a write.
function refresh(device, delay = 1500) {
    const s = runtime(device);
    // Each channel keeps its own deadline. A click or unrelated setting must
    // not spend the late recovery attempt before the panel can respond.
    // Do not let another request overwrite the context of an in-flight snapshot.
    const due = Math.max(snapshotBusyUntil(s), Math.min(needsQuery(s) ? Date.now() + delay : Infinity,
        ...[...s.resuming.values()].map(check => nextRead(s, check))));
    if (s.querying || !Number.isFinite(due) || (s.timer && s.due <= due)) return;
    clearTimeout(s.timer);
    s.due = due;
    s.timer = setTimeout(async () => {
        s.timer = undefined;
        if (!panel(device) || sessions.get(device.ieeeAddr) !== s) return;
        if (snapshotBusyUntil(s) > Date.now()) return refresh(device, 0);
        const returning = [...s.resuming.values()].filter(check => nextRead(s, check) <= Date.now() + 5);
        if (!returning.length && !needsQuery(s)) return refresh(device);
        s.querying = true;
        try {
            if (returning.length) {
                for (const check of returning) {
                    // Keep the late fallback without adding the full retry chain
                    // on top of time already spent waiting for the panel.
                    const offset = recoveryOffsets[check.attempt++];
                    check.due = offset === undefined ? Infinity : Math.max(Date.now() + snapshotHeader, check.start + offset);
                }
                await tuya.configureMagicPacket(device);
                if (sessions.get(device.ieeeAddr) !== s || !panel(device)) return;
            }
            if (needsQuery(s) || [...s.resuming.values()].some(check => returning.includes(check))) {
                await queryState(device);
            }
        } catch (error) {
            logger.warning(`ZMZ607 state query failed: ${error.message}`, 'zhc:zmz607');
        } finally {
            s.querying = false;
        }
        if (sessions.get(device.ieeeAddr) !== s) return;
        let retryDelay = Infinity;
        if (s.retries > 0 && needsQuery(s)) {
            s.retries--;
            // Share the next snapshot unless a mode/timer acknowledgement has a shorter timeout.
            const urgent = [...s.expected.values()].some(pending => pending?.confirm);
            retryDelay = returning.length && !urgent ? recoveryOffsets[0] - mergeDelay : 4500;
        } else if (!s.retries) {
            // Do not carry an unacknowledged write into unrelated future operations.
            for (const [dp, pending] of s.expected) {
                if (!pending?.confirm) s.expected.delete(dp);
            }
        }
        refresh(device, retryDelay);
    }, Math.max(0, due - Date.now()));
    s.timer.unref();
}

function check(value, max) {
    if (!Number.isInteger(value) || value < 0 || value > max) throw new Error(`Expected an integer from 0 to ${max}`);
    return value;
}

function decode(field, data) {
    if (field.type === raw) {
        const text = utf8.decode(data).replace(/\0+$/, '');
        if (text.includes('\0')) throw new Error('Embedded NUL');
        return text;
    }
    if (field.type === number && data.length === 4) {
        const value = data.readUInt32BE();
        if (field.property === 'backlight' && value === 101) return 100;
        return check(value, field.max);
    }
    if (field.type === bool && data.length === 1) return Boolean(check(data[0], 1));
    if (field.type === enumeration && data.length === 1) return check(data[0], field.choices.length - 1);
    throw new Error('Invalid payload length');
}

function encode(field, value) {
    if (field.type === raw) {
        if (typeof value !== 'string' || !value.trim() || value.includes('\0') || !value.isWellFormed() || [...value].length > 12) {
            throw new Error('Expected a non-blank name of up to 12 characters');
        }
        return Buffer.from(value, 'utf8');
    }
    if (field.type === number) return check(value, field.max);
    if (field.type === bool) {
        if (typeof value !== 'string' || !['OFF', 'ON'].includes(value.toUpperCase())) throw new Error('Expected ON or OFF');
        return value.toUpperCase() === 'ON';
    }
    return check(field.choices.indexOf(value), field.choices.length - 1);
}

function requireMode(meta, ch, mode) {
    if (ch > 4) return;
    const s = runtime(meta.device);
    if (!ready(s, ch)) refresh(meta.device, 0);
    if (!ready(s, ch) || s.changing.has(ch) || s.values.get(17 + ch) !== mode || Object.hasOwn(meta.message, `mode_${ch}`)) {
        throw new Error(`L${ch} requires confirmed ${mode ? 'scene' : 'switch'} mode and current state`);
    }
}

async function write(entity, device, dp, value) {
    const s = runtime(device);
    if (dp === 38) {
        // Global power-on writes also change all four individual policies.
        for (const ch of relays) s.expected.set(38 + ch, value);
    }
    if (dp >= 30 && dp <= 33) s.values.delete(dp);
    s.expected.set(dp, Buffer.isBuffer(value) ? value.toString() : value);
    s.retries = 1;
    try {
        await send[fields.get(dp).type](entity, dp, value);
    } finally {
        if (sessions.get(device.ieeeAddr) === s) refresh(device);
    }
}

async function writeOutput(entity, meta, ch, dp, value) {
    const s = runtime(meta.device);
    if (s.writing.has(ch) || s.changing.has(ch)) throw new Error(`L${ch} is busy`);
    if (dp === 23 + ch || value > 0) requireMode(meta, ch, 0);
    s.writing.add(ch);
    try {
        await write(entity, meta.device, dp, value);
    } finally {
        s.writing.delete(ch);
    }
}

function waitFor(s, dp, value) {
    if (s.values.get(dp) === value) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            s.expected.delete(dp);
            reject(new Error(`No confirmation for ZMZ607 DP ${dp}`));
        }, 9000);
        s.expected.set(dp, {value, confirm() { clearTimeout(timer); resolve(); }});
    });
}

async function changeMode(entity, meta, ch, target) {
    const s = runtime(meta.device);
    const mode = 17 + ch;
    const timer = 29 + ch;
    if (s.changing.has(ch) || s.writing.has(ch)) throw new Error(`L${ch} is busy`);
    if (s.values.get(mode) === target) return;
    s.changing.add(ch);
    s.values.delete(mode);
    s.values.delete(23 + ch);
    s.resuming.delete(ch);
    try {
        if (target === 1 && (s.values.get(timer) !== 0 || s.expected.has(timer))) {
            s.values.delete(timer);
            await write(entity, meta.device, timer, 0);
            await waitFor(s, timer, 0);
            if (s.values.get(timer) !== 0) throw new Error('Countdown cancellation was not confirmed');
        }
        if (sessions.get(meta.device.ieeeAddr) !== s) throw new Error('ZMZ607 session ended');
        if (s.query && Date.now() - s.query.at < snapshotHeader) s.query.changed.add(ch);
        if (target === 0) s.resuming.set(ch, null);
        await write(entity, meta.device, mode, target);
        await waitFor(s, mode, target);
    } finally {
        s.changing.delete(ch);
        s.expected.delete(mode);
        if (sessions.get(meta.device.ieeeAddr) === s) {
            if (!ready(s, ch)) refresh(meta.device);
            meta.deviceExposesChanged();
        }
    }
}

function setter(key, fn, endpoint) {
    toZigbee.push({
        key: [key],
        ...(endpoint && {endpoints: [endpoint]}),
        async convertSet(entity, _key, value, meta) {
            if (!panel(meta.device) || entity !== meta.device.getEndpoint(1)) throw new Error('Expected ZMZ607 endpoint 1');
            await fn(entity, value, meta);
        },
    });
}

function setting(dp, property, label, type, range, unit) {
    const field = {property, type, choices: range, max: range};
    fields.set(dp, field);
    let expose;
    if (type === enumeration) expose = e.enum(property, access.STATE_SET, range);
    if (type === bool) expose = e.binary(property, access.STATE_SET, 'ON', 'OFF');
    if (type === raw) expose = e.text(property, access.STATE_SET).withDescription('最多 12 个字符');
    if (type === number) expose = e.numeric(property, access.STATE_SET).withValueMin(0).withValueMax(range).withValueStep(1).withUnit(unit);
    if (dp === 38) expose.withDescription('同时覆盖四路来电状态，分路设置请在整机设置后修改');
    expose.withLabel(label).withCategory('config');
    if (dp >= 18 && dp <= 21) return expose;
    settings.push(expose);
    setter(property, async (entity, value, meta) => {
        const encoded = encode(field, value);
        if (dp >= 30 && dp <= 33) {
            return writeOutput(entity, meta, dp - 29, dp, encoded);
        }
        if (dp >= 38 && dp <= 42 && Object.hasOwn(meta.message, 'relay_status') &&
            relays.some(ch => Object.hasOwn(meta.message, `relay_status_${ch}`))) {
            throw new Error('Set the global power-on state before individual power-on states');
        }
        await write(entity, meta.device, dp, encoded);
    });
}

for (const ch of keys) {
    const button = `scene_button_${ch}`;
    controls[ch] = {button: e.enum(button, access.SET, ['press']).withLabel(`场景键 ${ch}`)};
    setter(button, async (_entity, value, meta) => {
        if (value !== 'press') throw new Error('Expected press');
        requireMode(meta, ch, 1);
        await meta.publish({action: `scene_${ch}`});
    });
    if (ch <= 4) {
        const endpoint = `l${ch}`;
        const mode = `mode_${ch}`;
        controls[ch].mode = setting(17 + ch, mode, `按键 ${ch} 模式`, enumeration, ['switch', 'scene']);
        setter(mode, (entity, value, meta) => changeMode(entity, meta, ch, encode(fields.get(17 + ch), value)));
        const relay = e.switch_().withState('state', false, `第 ${ch} 路继电器`, access.STATE_SET).withEndpoint(endpoint);
        relay.features[0].withLabel(`普通开关 ${ch}`);
        controls[ch].relay = relay;
        fields.set(23 + ch, {property: `state_${endpoint}`, type: bool});
        setter('state', async (entity, value, meta) => {
            await writeOutput(entity, meta, ch, 23 + ch, encode(fields.get(23 + ch), value));
        }, endpoint);
        setting(29 + ch, `countdown_${ch}`, `倒计时 ${ch}（0 取消）`, number, 43200, 's');
        setting(38 + ch, `relay_status_${ch}`, `来电状态 ${ch}`, enumeration, powerOn);
        setting(104 + ch, `switch_name_${ch}`, `普通开关 ${ch} 名称`, raw);
    }
    setting(ch <= 4 ? 110 + ch : 98 + ch, `scene_name_${ch}`, `场景键 ${ch} 名称`, raw);
}

setting(38, 'relay_status', '整机来电状态', enumeration, powerOn);
setting(101, 'child_lock', '童锁', bool);
setting(102, 'backlight', '背光亮度', number, 100, '%');
setting(120, 'screen_timeout', '自动熄屏', enumeration, ['never', '10s', '20s', '30s', '45s', '60s']);
setting(121, 'radar_distance', '雷达距离', enumeration, ['short', 'medium_short', 'medium', 'medium_long', 'long']);

function accept(s, dp, value) {
    const pending = s.expected.get(dp);
    const expected = pending?.value ?? pending;
    if (dp >= 18 && dp <= 21) {
        const ch = dp - 17;
        if (s.changing.has(ch) && value !== expected) return false;
        if (!s.changing.has(ch) && s.query?.changed.has(ch) && Date.now() - s.query.at < snapshotHeader &&
            s.values.has(dp) && s.values.get(dp) !== value) return false;
        if (value === 1 || s.values.get(dp) === 1 || s.resuming.get(ch) === null) {
            s.values.delete(23 + ch);
            if (value === 1) s.resuming.delete(ch);
            else resumeRelay(s, ch);
        }
    }
    if (dp >= 24 && dp <= 27) {
        const ch = dp - 23;
        // A relay report received before the new mode may be from an older snapshot.
        if (s.values.get(dp - 6) === 1 || ((s.changing.has(ch) || s.resuming.has(ch)) && !s.values.has(dp - 6))) return false;
        if (s.query?.changed.has(ch) && Date.now() - s.query.at < snapshotHeader) return false;
        s.resuming.delete(ch);
    }
    s.values.set(dp, value);
    const ticking = dp >= 30 && dp <= 33 && typeof expected === 'number' && value > 0 && value < expected;
    if (value === expected || ticking) {
        s.expected.delete(dp);
        pending?.confirm?.();
    }
    return true;
}

const reports = {
    cluster: 'manuSpecificTuya',
    type: tuya.fz.datapoints.type,
    async convert(model, msg, publish, _options, meta) {
        if (msg.endpoint.ID !== 1 || !panel(msg.device)) return;
        const s = runtime(msg.device);
        const items = msg.data.dpValues;
        const result = {};
        const before = relays.map(ch => visibleMode(s, ch));
        const modes = relays.map(ch => s.values.get(17 + ch));
        const transaction = [msg.meta.zclTransactionSequenceNumber, msg.data.seq, msg.type,
            ...items.map(d => `${d.dp}:${d.datatype}:${Buffer.from(d.data).toString('hex')}`)].join('/');
        const key = `${msg.device.ieeeAddr}:zmz607:${msg.type}:${items[0]?.dp}`;
        if (hasAlreadyProcessedMessage(msg, model, transaction, key)) return;

        // In a combined frame the mode determines whether the relay is valid.
        const ordered = items.length > 1 ? [...items].sort((a, b) => a.dp - b.dp) : items;
        for (const {dp, datatype, data} of ordered) {
            if (dp >= 1 && dp <= 6) {
                if (msg.type === 'commandDataReport' && items.length === 1 && datatype === enumeration &&
                    data.length === 1 && data[0] === 0 && (dp > 4 || (!s.changing.has(dp) && s.values.get(17 + dp) === 1))) {
                    await publish({action: `scene_${dp}`});
                }
                continue;
            }
            const field = fields.get(dp);
            if (!field) {
                logger.debug(`Unmapped DP ${dp}, type ${datatype}, length ${data.length}`, 'zhc:zmz607');
                continue;
            }
            try {
                if (field.type !== datatype || items.filter(item => item.dp === dp).length !== 1) throw new Error('Invalid DP record');
                const value = decode(field, Buffer.from(data));
                observeSnapshot(s, dp);
                if (!accept(s, dp, value)) continue;
                result[field.property] = datatype === bool ? (value ? 'ON' : 'OFF') :
                    datatype === enumeration ? field.choices[value] : value;
            } catch (error) {
                s.values.delete(dp);
                if (dp >= 18 && dp <= 21) {
                    s.values.delete(dp + 6);
                    if (s.resuming.has(dp - 17)) s.resuming.set(dp - 17, null);
                }
                logger.debug(`Invalid DP ${dp}: ${error.message}`, 'zhc:zmz607');
            }
        }
        if (relays.some(ch => !s.changing.has(ch) && before[ch - 1] !== visibleMode(s, ch))) {
            meta.deviceExposesChanged();
        }
        if (relays.some(ch => !s.changing.has(ch) && !ready(s, ch) && modes[ch - 1] !== s.values.get(17 + ch))) refresh(msg.device);
        if (Object.keys(result).length) return result;
    },
};

export default {
    fingerprint: [{manufacturerName, modelID: 'TS0601'}],
    model: 'ZMZ607',
    vendor: 'Zemismart',
    description: 'Six-key display switch with four relays and two dedicated scene keys',
    endpoint: () => endpoints,
    meta: {multiEndpoint: true},
    fromZigbee: [reports, ...tuya.modernExtend.tuyaBase({timeStart: '1970'}).fromZigbee],
    toZigbee,
    async configure(device, coordinator) {
        if (!panel(device)) return;
        await tuya.configureMagicPacket(device, coordinator);
        await queryState(device);
    },
    onEvent(event) {
        if (event.type === 'stop') {
            clearTimeout(sessions.get(event.data.ieeeAddr)?.timer);
            sessions.delete(event.data.ieeeAddr);
            return;
        }
        const device = event.data.device;
        if (!panel(device)) return;
        const s = runtime(device);
        if (event.type === 'start' || event.type === 'deviceAnnounce') {
            s.values.clear();
            s.resuming.clear();
            s.query = undefined;
            s.lastSnapshot = undefined;
            s.retries = 2;
            refresh(device, 300);
            event.data.deviceExposesChanged();
        }
    },
    exposes(device) {
        const rows = [];
        const s = panel(device) && runtime(device);
        // A hot load on an already paired device may not receive the startup event.
        if (s && !s.started) {
            s.started = true;
            s.retries = 2;
            refresh(device, 500);
        }
        for (const ch of relays) {
            rows.push(controls[ch].mode);
            const mode = s && visibleMode(s, ch);
            if (mode === 0) rows.push(controls[ch].relay);
            if (mode === 1) rows.push(controls[ch].button);
        }
        return [...rows, controls[5].button, controls[6].button, ...settings, e.action(keys.map(ch => `scene_${ch}`))];
    },
};
