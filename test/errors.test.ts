import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeError, fail, hostError, isRetryable, ok, sdkError, unwrap } from '../src/sdk/errors';

test('a wrong password and a locked account are auth errors and never retryable', () => {
    for (const code of [1, 153]) {
        const error = sdkError('NET_DVR_Login_V40', code);
        assert.equal(error.kind, 'auth');
        assert.equal(isRetryable(error), false);
    }
});

test('network and session errors are retryable', () => {
    for (const code of [7, 8, 9, 10, 47, 102, 154]) assert.equal(isRetryable(sdkError('op', code)), true);
    assert.equal(isRetryable(hostError('op', 'worker died')), true);
});

test('unknown codes keep the number and are not retried', () => {
    const error = sdkError('NET_DVR_Something', 9999);
    assert.equal(error.name, 'NET_DVR_ERROR_9999');
    assert.equal(error.kind, 'unknown');
    assert.equal(isRetryable(error), false);
});

test('describeError gives one readable line with the hint', () => {
    assert.equal(
        describeError(sdkError('NET_DVR_Login_V40', 1)),
        'NET_DVR_Login_V40 failed: NET_DVR_PASSWORD_ERROR (1). Check the doorbell username and password.',
    );
    assert.equal(describeError(hostError('login', 'session stopped')), 'login failed: HOST_ERROR. session stopped');
});

test('unwrap returns the value or throws the description', () => {
    assert.equal(unwrap(ok(5)), 5);
    assert.throws(() => unwrap(fail(sdkError('NET_DVR_StartVoiceCom_MR_V30', 31))), /talk channel is busy/);
});
