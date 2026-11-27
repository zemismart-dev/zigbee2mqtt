import {presets as e} from 'zigbee-herdsman-converters/lib/exposes';
import * as tuya from 'zigbee-herdsman-converters/lib/tuya';

export default {
    fingerprint: tuya.fingerprint('TS0601', ['_TZE284_qgtqlkhm']),
    model: 'ZW-EU-02-PS',
    vendor: 'Zemismart',
    description: 'Two-channel in-wall relay with power monitoring',
    extend: [tuya.modernExtend.tuyaBase({dp: true, queryOnConfigure: true, timeStart: '1970'})],
    exposes: [
        e.switch().withEndpoint('l1'),
        e.switch().withEndpoint('l2'),
        e.switch().withDescription('Controls both relays'),
        tuya.exposes.countdown().withEndpoint('l1'),
        tuya.exposes.countdown().withEndpoint('l2'),
        e.current(),
        e.power(),
        e.voltage(),
    ],
    endpoint: () => ({default: 1, l1: 1, l2: 1}),
    meta: {
        multiEndpoint: true,
        tuyaDatapoints: [
            [1, 'state_l1', tuya.valueConverter.onOff],
            [2, 'state_l2', tuya.valueConverter.onOff],
            [7, 'countdown_l1', tuya.valueConverter.countdown],
            [8, 'countdown_l2', tuya.valueConverter.countdown],
            [13, 'state', tuya.valueConverter.onOff],
            [21, 'current', {from: tuya.valueConverter.divideBy1000.from}],
            [22, 'power', {from: tuya.valueConverter.divideBy10.from}],
            [23, 'voltage', {from: tuya.valueConverter.divideBy10.from}],
        ],
    },
};
