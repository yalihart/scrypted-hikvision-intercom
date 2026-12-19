(() => {
    const TOKEN_KEY = 'hik-local-api-token';
    const base = '/api/v1';
    if (new URL(base, location.href).origin !== location.origin) {
        throw new Error('Test page only talks to its own origin');
    }

    const $ = (id) => document.getElementById(id);
    const tokenInput = $('token');
    const tokenStatus = $('token-status');
    const statusError = $('status-error');
    const lockFeedback = $('lock-feedback');
    const sseFeed = $('sse-feed');
    const recentBody = $('recent-body');
    const locksEl = $('locks');
    const snapshot = $('snapshot');
    const confirmDialog = $('confirm-unlock');
    const confirmText = $('confirm-unlock-text');

    const liveVideo = $('live-video');
    const videoOverlay = $('video-overlay');
    const rtcBadge = $('rtc-badge');
    const talkBadge = $('talk-badge');
    const rtcStatus = $('rtc-status');
    const rtcError = $('rtc-error');
    const micWarning = $('mic-warning');
    const rtcStreamSelect = $('rtc-stream');
    const rtcConnectBtn = $('rtc-connect');
    const rtcDisconnectBtn = $('rtc-disconnect');
    const rtcSpeakerBtn = $('rtc-speaker');
    const talkToggleBtn = $('talk-toggle');
    const talkPttBtn = $('talk-ptt');

    let snapshotUrl = '';
    const pictureUrls = new Map();
    let sseAbort = null;
    let pendingUnlockId = '';

    let pc = null;
    let rtcSessionId = '';
    let rtcAudioMode = 'recvonly';
    let micStream = null;
    let micTrack = null;
    let talkToggledOn = false;
    let pttHeld = false;

    const micSupported = Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
    if (!micSupported) {
        micWarning.hidden = false;
        talkToggleBtn.disabled = true;
        talkPttBtn.disabled = true;
    }

    function token() {
        return (sessionStorage.getItem(TOKEN_KEY) || tokenInput.value || '').trim();
    }

    function setHint(el, value) {
        el.textContent = value;
    }

    function text(el, value, className) {
        el.textContent = value || '—';
        el.className = className || '';
    }

    function setRtcError(msg) {
        rtcError.hidden = !msg;
        rtcError.textContent = msg || '';
    }

    function setRtcState(label, live) {
        rtcBadge.textContent = label;
        rtcBadge.className = 'badge' + (live ? ' live' : '');
        videoOverlay.hidden = live;
        if (!live) videoOverlay.textContent = label;
    }

    function updateTalkBadge(talk) {
        const owner = (talk && talk.owner) || 'none';
        const route = (talk && talk.route) || 'none';
        const summary = owner === 'none' ? 'idle' : owner + ' (' + route + ')';
        talkBadge.textContent = 'Talk: ' + summary;
        talkBadge.className = 'badge' + (owner !== 'none' ? ' busy' : '');
        text($('talk-state'), summary);
    }

    async function api(path, options = {}) {
        const headers = Object.assign({}, options.headers);
        const t = token();
        if (t) headers.Authorization = 'Bearer ' + t;
        if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
        const res = await fetch(base + path, Object.assign({}, options, { headers }));
        const type = res.headers.get('content-type') || '';
        if (!res.ok) {
            let message = res.status + ' ' + res.statusText;
            if (type.includes('json')) {
                try {
                    const body = await res.json();
                    if (body && body.error) {
                        message = res.status + ' ' + body.error.code + ': ' + (body.error.message || '');
                    }
                } catch {
                    // keep status text
                }
            }
            throw new Error(message);
        }
        if (type.includes('json')) return res.json();
        if (type.includes('image/')) return res.blob();
        return res;
    }

    async function waitIceComplete(peer) {
        if (peer.iceGatheringState === 'complete') return;
        await new Promise((resolve) => {
            const timer = setTimeout(resolve, 2500);
            const onChange = () => {
                if (peer.iceGatheringState === 'complete') {
                    clearTimeout(timer);
                    peer.removeEventListener('icegatheringstatechange', onChange);
                    resolve();
                }
            };
            peer.addEventListener('icegatheringstatechange', onChange);
        });
    }

    function preferPcmu(transceiver) {
        if (typeof transceiver.setCodecPreferences !== 'function') return;
        if (typeof RTCRtpSender === 'undefined' || typeof RTCRtpSender.getCapabilities !== 'function') return;
        const caps = RTCRtpSender.getCapabilities('audio');
        if (!caps || !caps.codecs) return;
        const pcmu = caps.codecs.filter((c) => c.mimeType.toLowerCase() === 'audio/pcmu');
        const rest = caps.codecs.filter((c) => c.mimeType.toLowerCase() !== 'audio/pcmu');
        if (pcmu.length) {
            try {
                transceiver.setCodecPreferences(pcmu.concat(rest));
            } catch {
                // browser rejected codec list; keep default
            }
        }
    }

    function stopMicTracks() {
        if (micStream) {
            for (const track of micStream.getTracks()) track.stop();
            micStream = null;
        }
        micTrack = null;
        talkToggledOn = false;
        pttHeld = false;
        talkToggleBtn.textContent = 'Start Talk';
        talkToggleBtn.classList.remove('active');
        talkPttBtn.classList.remove('active');
    }

    async function disconnectWebRtc(notifyServer = true) {
        const oldId = rtcSessionId;
        rtcSessionId = '';
        rtcAudioMode = 'recvonly';
        if (pc) {
            try {
                pc.close();
            } catch {
                // ignore
            }
            pc = null;
        }
        stopMicTracks();
        liveVideo.srcObject = null;
        rtcConnectBtn.hidden = false;
        rtcDisconnectBtn.hidden = true;
        rtcSpeakerBtn.disabled = true;
        setRtcState('Disconnected', false);
        setHint(rtcStatus, '');
        if (notifyServer && oldId) {
            try {
                await api('/webrtc/sessions/' + encodeURIComponent(oldId), { method: 'DELETE' });
            } catch {
                // session may already be closed
            }
        }
    }

    async function connectWebRtc(audioMode = 'recvonly') {
        setRtcError('');
        await disconnectWebRtc(true);
        setRtcState('Connecting…', false);
        rtcConnectBtn.hidden = true;
        rtcDisconnectBtn.hidden = false;

        try {
            const peer = new RTCPeerConnection({ iceServers: [] });
            pc = peer;
            const remoteStream = new MediaStream();
            liveVideo.srcObject = remoteStream;

            peer.addEventListener('track', (ev) => {
                remoteStream.addTrack(ev.track);
                void liveVideo.play().catch(() => undefined);
            });
            peer.addEventListener('connectionstatechange', () => {
                if (peer !== pc) return;
                if (peer.connectionState === 'connected') {
                    setRtcState('Connected', true);
                    rtcSpeakerBtn.disabled = false;
                } else if (peer.connectionState === 'failed' || peer.connectionState === 'closed') {
                    void disconnectWebRtc(false);
                }
            });

            peer.addTransceiver('video', { direction: 'recvonly' });
            let audioTx;
            if (audioMode === 'sendrecv') {
                if (!micSupported) throw new Error('Microphone unavailable (HTTPS required on LAN)');
                micStream = await navigator.mediaDevices.getUserMedia({
                    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
                    video: false,
                });
                micTrack = micStream.getAudioTracks()[0] || null;
                if (!micTrack) throw new Error('No microphone track available');
                audioTx = peer.addTransceiver(micTrack, { direction: 'sendrecv' });
            } else {
                audioTx = peer.addTransceiver('audio', { direction: 'recvonly' });
            }
            preferPcmu(audioTx);

            const offer = await peer.createOffer();
            await peer.setLocalDescription(offer);
            await waitIceComplete(peer);

            const localSdp = (peer.localDescription && peer.localDescription.sdp) || offer.sdp;
            const created = await api('/webrtc/sessions', {
                method: 'POST',
                body: JSON.stringify({
                    sdp: localSdp,
                    video: rtcStreamSelect.value || 'sub',
                    audio: audioMode,
                }),
            });

            if (peer !== pc) return;
            rtcSessionId = created.id;
            rtcAudioMode = audioMode;
            updateTalkBadge(created.talk);
            await peer.setRemoteDescription({ type: 'answer', sdp: created.sdp });
            setHint(rtcStatus, audioMode === 'sendrecv' ? 'Two-way audio active.' : 'View-only stream active.');
        } catch (e) {
            setRtcError(e instanceof Error ? e.message : String(e));
            await disconnectWebRtc(false);
        }
    }

    async function toggleTalk() {
        if (!micSupported) return;
        setRtcError('');
        if (talkToggledOn && micTrack) {
            talkToggledOn = false;
            micTrack.enabled = false;
            talkToggleBtn.textContent = 'Start Talk';
            talkToggleBtn.classList.remove('active');
            setHint(rtcStatus, 'Microphone muted (call stays up).');
            return;
        }
        if (pc && rtcAudioMode === 'sendrecv' && micTrack) {
            talkToggledOn = true;
            micTrack.enabled = true;
            talkToggleBtn.textContent = 'Mute Mic';
            talkToggleBtn.classList.add('active');
            setHint(rtcStatus, 'Microphone live.');
            return;
        }
        await connectWebRtc('sendrecv');
        if (micTrack) {
            talkToggledOn = true;
            micTrack.enabled = true;
            talkToggleBtn.textContent = 'Mute Mic';
            talkToggleBtn.classList.add('active');
        }
    }

    async function startPtt(ev) {
        if (!micSupported) return;
        ev.preventDefault();
        setRtcError('');
        pttHeld = true;
        talkPttBtn.classList.add('active');
        if (pc && rtcAudioMode === 'sendrecv' && micTrack) {
            micTrack.enabled = true;
            setHint(rtcStatus, 'PTT active (release to mute).');
            return;
        }
        await connectWebRtc('sendrecv');
        if (micTrack) {
            micTrack.enabled = pttHeld || talkToggledOn;
            if (pttHeld) setHint(rtcStatus, 'PTT active (release to mute).');
        }
    }

    function stopPtt() {
        if (!pttHeld) return;
        pttHeld = false;
        talkPttBtn.classList.remove('active');
        if (micTrack && !talkToggledOn) {
            micTrack.enabled = false;
            setHint(rtcStatus, 'PTT muted.');
        }
    }

    function toggleSpeaker() {
        liveVideo.muted = !liveVideo.muted;
        rtcSpeakerBtn.textContent = liveVideo.muted ? 'Unmute Speaker' : 'Mute Speaker';
        if (!liveVideo.muted) void liveVideo.play().catch(() => undefined);
    }

    function saveToken() {
        const value = tokenInput.value.trim();
        if (value) sessionStorage.setItem(TOKEN_KEY, value);
        else sessionStorage.removeItem(TOKEN_KEY);
        setHint(tokenStatus, value ? 'Saved in this tab only.' : 'No token in this tab.');
        connectSse();
        refreshAll();
    }

    function clearToken() {
        tokenInput.value = '';
        sessionStorage.removeItem(TOKEN_KEY);
        setHint(tokenStatus, 'Token cleared from this tab.');
        disconnectSse();
        void disconnectWebRtc(false);
    }

    async function refreshStatus() {
        try {
            const status = await api('/status');
            text(
                $('reg-state'),
                status.registration && status.registration.state,
                'state-' + ((status.registration && status.registration.state) || ''),
            );
            text($('reg-number'), status.registration && status.registration.number);
            text(
                $('call-state'),
                status.call && status.call.state,
                'state-' + ((status.call && status.call.state) || ''),
            );
            updateTalkBadge(status.talk);
            const scheme = status.api && status.api.tls ? 'https://' : 'http://';
            const bind = status.api ? scheme + status.api.bindAddress + ':' + status.api.port : '';
            text($('api-bind'), bind);
            renderLocks(status.locks || []);
            statusError.hidden = true;
            statusError.textContent = '';
        } catch (e) {
            statusError.hidden = false;
            statusError.textContent = e instanceof Error ? e.message : String(e);
        }
    }

    function renderLocks(locks) {
        locksEl.textContent = '';
        if (!locks.length) {
            locksEl.textContent = 'No locks configured.';
            return;
        }
        for (const lock of locks) {
            const row = document.createElement('div');
            row.className = 'lock';
            const label = document.createElement('span');
            label.textContent = (lock.name || 'Door ' + lock.id) + ' · ' + (lock.state || 'unknown');
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = 'Unlock';
            button.addEventListener('click', () => requestUnlock(lock));
            row.appendChild(label);
            row.appendChild(button);
            locksEl.appendChild(row);
        }
    }

    function requestUnlock(lock) {
        pendingUnlockId = String(lock.id);
        confirmText.textContent = 'Open ' + (lock.name || 'door ' + lock.id) + '? Sends confirm:true.';
        if (typeof confirmDialog.showModal === 'function') confirmDialog.showModal();
        else if (window.confirm(confirmText.textContent)) void sendUnlock(pendingUnlockId);
    }

    async function sendUnlock(id) {
        setHint(lockFeedback, 'Unlocking door ' + id + '…');
        try {
            await api('/locks/' + encodeURIComponent(id) + '/unlock', {
                method: 'POST',
                body: JSON.stringify({ confirm: true }),
            });
            setHint(lockFeedback, 'Door ' + id + ' unlock command sent.');
            await refreshStatus();
            await refreshRecent();
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            setHint(lockFeedback, '');
            statusError.hidden = false;
            statusError.textContent = msg;
        }
    }

    confirmDialog.addEventListener('close', () => {
        if (confirmDialog.returnValue === 'ok' && pendingUnlockId) void sendUnlock(pendingUnlockId);
        pendingUnlockId = '';
    });

    async function callAction(action) {
        try {
            await api('/calls/current/' + action, { method: 'POST', body: '{}' });
            await refreshStatus();
        } catch (e) {
            statusError.hidden = false;
            statusError.textContent = e instanceof Error ? e.message : String(e);
        }
    }

    async function refreshSnapshot() {
        try {
            const blob = await api('/snapshot');
            if (snapshotUrl) URL.revokeObjectURL(snapshotUrl);
            snapshotUrl = URL.createObjectURL(blob);
            snapshot.src = snapshotUrl;
            $('snapshot-caption').textContent = 'Updated ' + new Date().toLocaleTimeString();
        } catch (e) {
            $('snapshot-caption').textContent = e instanceof Error ? e.message : String(e);
        }
    }

    function detailFor(event) {
        const parts = [];
        if (event.talkOwner) parts.push(event.talkOwner + (event.talkRoute ? ' (' + event.talkRoute + ')' : ''));
        if (event.source) parts.push(event.source);
        if (event.lockName || event.lockId) parts.push(event.lockName || 'lock ' + event.lockId);
        if (event.person) parts.push(event.person);
        if (event.card) parts.push('card ' + event.card);
        if (event.registration) parts.push(event.registration);
        if (event.message) parts.push(event.message);
        return parts.join(' · ');
    }

    function appendFeed(event) {
        const item = document.createElement('li');
        const when = document.createElement('span');
        when.className = 't';
        when.textContent = event.at || '';
        const body = document.createElement('span');
        body.textContent = (event.type || '') + (detailFor(event) ? ' · ' + detailFor(event) : '');
        item.appendChild(when);
        item.appendChild(body);
        sseFeed.insertBefore(item, sseFeed.firstChild);
        while (sseFeed.childNodes.length > 100) sseFeed.removeChild(sseFeed.lastChild);
    }

    async function pictureCell(event) {
        const cell = document.createElement('td');
        if (!event.picture) {
            cell.textContent = '—';
            return cell;
        }
        try {
            const blob = await api('/events/' + encodeURIComponent(event.id) + '/picture');
            const url = URL.createObjectURL(blob);
            const prev = pictureUrls.get(event.id);
            if (prev) URL.revokeObjectURL(prev);
            pictureUrls.set(event.id, url);
            const img = document.createElement('img');
            img.alt = 'Event ' + event.id;
            img.src = url;
            cell.appendChild(img);
        } catch {
            cell.textContent = 'unavailable';
        }
        return cell;
    }

    async function refreshRecent() {
        const type = $('filter-type').value.trim();
        const limit = $('filter-limit').value.trim() || '20';
        const query = new URLSearchParams({ limit });
        if (type) query.set('type', type);
        try {
            const page = await api('/events/recent?' + query.toString());
            recentBody.textContent = '';
            for (const event of page.events || []) {
                const tr = document.createElement('tr');
                const cells = [event.at, event.type, detailFor(event)];
                for (const value of cells) {
                    const td = document.createElement('td');
                    td.textContent = value || '';
                    tr.appendChild(td);
                }
                tr.appendChild(await pictureCell(event));
                recentBody.appendChild(tr);
            }
            if (!recentBody.childNodes.length) {
                const tr = document.createElement('tr');
                const td = document.createElement('td');
                td.colSpan = 4;
                td.textContent = 'No events.';
                tr.appendChild(td);
                recentBody.appendChild(tr);
            }
        } catch (e) {
            recentBody.textContent = '';
            const tr = document.createElement('tr');
            const td = document.createElement('td');
            td.colSpan = 4;
            td.textContent = e instanceof Error ? e.message : String(e);
            tr.appendChild(td);
            recentBody.appendChild(tr);
        }
    }

    function setSseBadge(label, live) {
        const el = $('sse-state');
        el.textContent = label;
        el.className = 'badge' + (live ? ' live' : '');
    }

    function disconnectSse() {
        if (sseAbort) {
            sseAbort.abort();
            sseAbort = null;
        }
        setSseBadge('Disconnected', false);
    }

    function connectSse() {
        disconnectSse();
        if (!token()) {
            setSseBadge('Waiting for token', false);
            return;
        }
        const controller = new AbortController();
        sseAbort = controller;
        setSseBadge('Connecting…', false);
        fetch(base + '/events', {
            headers: { Authorization: 'Bearer ' + token() },
            signal: controller.signal,
        })
            .then(async (res) => {
                if (!res.ok || !res.body) throw new Error(res.status + ' ' + res.statusText);
                setSseBadge('Live', true);
                const reader = res.body.getReader();
                const decoder = new TextDecoder();
                let buffer = '';
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    buffer += decoder.decode(value, { stream: true });
                    let idx;
                    while ((idx = buffer.indexOf('\n\n')) >= 0) {
                        const frame = buffer.slice(0, idx);
                        buffer = buffer.slice(idx + 2);
                        const dataLine = frame.split('\n').find((line) => line.startsWith('data: '));
                        if (!dataLine) continue;
                        try {
                            const event = JSON.parse(dataLine.slice(6));
                            appendFeed(event);
                            if (event.type === 'talk') {
                                updateTalkBadge({ owner: event.talkOwner, route: event.talkRoute });
                                if (
                                    rtcSessionId &&
                                    event.talkOwner !== 'api:' + rtcSessionId &&
                                    (talkToggledOn || pttHeld)
                                ) {
                                    stopMicTracks();
                                    setHint(rtcStatus, event.message || 'Talk ended.');
                                }
                            }
                            if (
                                event.type === 'ring' ||
                                event.type === 'answered' ||
                                event.type === 'hangup' ||
                                event.type === 'cancel' ||
                                event.type === 'unlock' ||
                                event.type === 'registration'
                            ) {
                                void refreshStatus();
                            }
                            void refreshRecent();
                        } catch {
                            // ignore malformed frames
                        }
                    }
                }
                setSseBadge('Closed', false);
            })
            .catch((e) => {
                if (controller.signal.aborted) return;
                setSseBadge('Error: ' + (e instanceof Error ? e.message : String(e)), false);
            });
    }

    function refreshAll() {
        void refreshStatus();
        void refreshSnapshot();
        void refreshRecent();
    }

    $('save-token').addEventListener('click', saveToken);
    $('clear-token').addEventListener('click', clearToken);
    tokenInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') saveToken();
    });
    $('answer').addEventListener('click', () => void callAction('answer'));
    $('reject').addEventListener('click', () => void callAction('reject'));
    $('hangup').addEventListener('click', () => void callAction('hangup'));
    $('refresh-snapshot').addEventListener('click', () => void refreshSnapshot());
    $('refresh-recent').addEventListener('click', () => void refreshRecent());
    $('filters').addEventListener('submit', (e) => {
        e.preventDefault();
        void refreshRecent();
    });

    rtcConnectBtn.addEventListener('click', () => void connectWebRtc('recvonly'));
    rtcDisconnectBtn.addEventListener('click', () => void disconnectWebRtc(true));
    rtcSpeakerBtn.addEventListener('click', toggleSpeaker);
    talkToggleBtn.addEventListener('click', () => void toggleTalk());
    talkPttBtn.addEventListener('pointerdown', (ev) => void startPtt(ev));
    talkPttBtn.addEventListener('pointerup', stopPtt);
    talkPttBtn.addEventListener('pointercancel', stopPtt);
    talkPttBtn.addEventListener('pointerleave', stopPtt);

    window.addEventListener('beforeunload', () => {
        disconnectSse();
        if (rtcSessionId && pc) {
            try {
                pc.close();
            } catch {
                // ignore
            }
        }
    });

    const saved = sessionStorage.getItem(TOKEN_KEY) || '';
    if (saved) {
        tokenInput.value = saved;
        setHint(tokenStatus, 'Loaded from this tab.');
        connectSse();
        refreshAll();
    } else {
        setHint(tokenStatus, 'Paste a token created in Scrypted settings.');
    }
})();
