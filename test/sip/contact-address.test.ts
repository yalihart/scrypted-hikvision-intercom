import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { NetworkInterfaceInfo } from 'node:os';
import {
    isRfc1918Ipv4,
    isSkippedLanInterface,
    parseDefaultRouteInterface,
    pickContactAddress,
    type InterfaceMap,
} from '../../src/sip/ua';

function ipv4(address: string, family: 'IPv4' | 4 = 'IPv4'): NetworkInterfaceInfo {
    return {
        address,
        family,
        internal: false,
        netmask: '255.255.255.0',
        mac: '00:00:00:00:00:00',
        cidr: `${address}/24`,
    } as NetworkInterfaceInfo;
}

const crowded: InterfaceMap = {
    docker0: [ipv4('172.17.0.1')],
    veth123: [ipv4('169.254.1.1')],
    'br-abcd': [ipv4('172.18.0.1')],
    tun0: [ipv4('10.8.0.1')],
    wg0: [ipv4('10.7.0.1')],
    eth0: [ipv4('192.168.1.50')],
    lo: [{ ...ipv4('127.0.0.1'), internal: true }],
};

const routeTable = [
    'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT',
    'docker0\t00000000\t00000000\t0003\t0\t0\t0\t00000000\t0\t0\t0',
    'eth0\t00000000\t0100000A\t0003\t0\t0\t100\t00000000\t0\t0\t0',
    'eth0\t0000000A\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0',
].join('\n');

test('skip list matches docker*, veth*, br-*, tun*, and wg*', () => {
    for (const name of ['docker0', 'docker_gwbridge', 'veth123abc', 'br-abcd123', 'tun0', 'wg0', 'wg-home']) {
        assert.equal(isSkippedLanInterface(name), true, name);
    }
    for (const name of ['eth0', 'enp0s3', 'wlan0', 'wlp2s0', 'end0', 'br0']) {
        assert.equal(isSkippedLanInterface(name), false, name);
    }
});

test('RFC1918 includes 10/8, 192.168/16 and only 172.16/12', () => {
    assert.equal(isRfc1918Ipv4('192.168.1.50'), true);
    assert.equal(isRfc1918Ipv4('192.168.1.1'), true);
    assert.equal(isRfc1918Ipv4('172.16.0.1'), true);
    assert.equal(isRfc1918Ipv4('172.31.255.255'), true);
    assert.equal(isRfc1918Ipv4('172.15.0.1'), false);
    assert.equal(isRfc1918Ipv4('172.32.0.1'), false);
    assert.equal(isRfc1918Ipv4('172.17.0.1'), true);
});

test('parseDefaultRouteInterface skips virtual default routes', () => {
    assert.equal(parseDefaultRouteInterface(routeTable), 'eth0');
    assert.equal(
        parseDefaultRouteInterface(
            ['Iface\tDestination\tGateway', 'docker0\t00000000\t00000000', 'eth0\t0000000A\t00000000'].join('\n'),
        ),
        undefined,
        'a default route only on docker0 is ignored',
    );
});

test('pickContactAddress prefers an explicit stored IPv4 such as 192.168.1.50', () => {
    assert.equal(
        pickContactAddress('192.168.1.50', { interfaces: crowded, defaultRouteTable: routeTable }),
        '192.168.1.50',
    );
    assert.equal(
        pickContactAddress(undefined, {
            storedIpv4: '192.168.1.50',
            interfaces: crowded,
            defaultRouteIface: 'docker0',
        }),
        '192.168.1.50',
    );
    assert.equal(
        pickContactAddress('0.0.0.0', {
            storedIpv4: '192.168.1.50',
            interfaces: crowded,
            defaultRouteTable: routeTable,
        }),
        '192.168.1.50',
    );
    assert.equal(
        pickContactAddress(undefined, {
            storedIpv4: '0.0.0.0',
            interfaces: crowded,
            defaultRouteTable: routeTable,
        }),
        '192.168.1.50',
        'a stored 0.0.0.0 is not used as the bind; detection runs instead',
    );
});

test('pickContactAddress uses the default-route interface and skips virtual NICs', () => {
    assert.equal(pickContactAddress(undefined, { interfaces: crowded, defaultRouteTable: routeTable }), '192.168.1.50');
    // docker0 would previously win because 172.17.0.1 starts with 172. and appears first.
    assert.equal(pickContactAddress(undefined, { interfaces: crowded, defaultRouteTable: '' }), '192.168.1.50');
    const onlyVirtual: InterfaceMap = {
        docker0: [ipv4('172.17.0.1')],
        'br-abcd': [ipv4('172.18.0.1')],
        tun0: [ipv4('10.8.0.1')],
    };
    assert.equal(pickContactAddress(undefined, { interfaces: onlyVirtual, defaultRouteTable: routeTable }), undefined);
});

test('pickContactAddress can read a numeric IPv4 family and a non-private address on the default route', () => {
    const nets: InterfaceMap = {
        docker0: [ipv4('172.17.0.1')],
        eth0: [ipv4('203.0.113.10', 4)],
    };
    assert.equal(pickContactAddress(undefined, { interfaces: nets, defaultRouteIface: 'eth0' }), '203.0.113.10');
});
