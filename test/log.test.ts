import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeLogValue, formatLog } from '../src/log';

test('formatLog writes scope, message, and defined fields', () => {
    assert.equal(formatLog('rtp', 'bridge stopped'), 'rtp: bridge stopped');
    assert.equal(
        formatLog('rtp', 'bridge stopped', { in: 396, out: 821, lastFrom: undefined, ssrc: 1 }),
        'rtp: bridge stopped in=396 out=821 ssrc=1',
    );
});

test('formatLog quotes and escapes values that would split the line', () => {
    assert.equal(escapeLogValue('192.168.1.20:9654'), '192.168.1.20:9654');
    assert.equal(escapeLogValue(821), '821');
    assert.equal(escapeLogValue('has space'), '"has space"');
    assert.equal(escapeLogValue('say "hi"'), '"say \\"hi\\""');
    assert.equal(escapeLogValue('line\nbreak'), '"line\\nbreak"');
    assert.equal(
        formatLog('rtp', 'learned source', { ua: 'eXosip\nWARN: spoofed' }),
        'rtp: learned source ua="eXosip\\nWARN: spoofed"',
    );
});

test('formatLog escapes U+2028 and U+2029 so they cannot split the line', () => {
    const lineSep = '\u2028';
    const paraSep = '\u2029';
    assert.equal(escapeLogValue(`before${lineSep}after`), '"before\\u2028after"');
    assert.equal(escapeLogValue(`before${paraSep}after`), '"before\\u2029after"');
    assert.equal(
        formatLog('rtp', 'learned source', { ua: `eXosip${lineSep}WARN: spoofed` }),
        'rtp: learned source ua="eXosip\\u2028WARN: spoofed"',
    );
});
