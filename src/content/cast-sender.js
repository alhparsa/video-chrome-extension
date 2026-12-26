/*
 * Real casting, without Google's Cast SDK.
 *
 * Chrome itself knows how to talk to cast devices. A page asks for it through
 * the Presentation API with a "cast:<app id>" URL: Chrome shows its own device
 * picker, launches that app on the chosen device (here the Default Media
 * Receiver, the stock player on every Chromecast) and hands the page a message
 * channel. Over that channel the page tells the app what to LOAD, and the
 * device then fetches and plays the stream by itself. Nothing is captured,
 * re-encoded or mirrored, and the tab is only the remote control.
 *
 * This is what a site's own Cast button does. The site normally gets there
 * through the Cast SDK, which is a script downloaded from Google and so
 * cannot be shipped inside an extension. The SDK is only a wrapper around
 * the channel though, and this file speaks the channel's messages directly.
 * The message format follows Chromium's side of it
 * (chrome/browser/media/router/providers/cast/cast_internal_message_util.cc):
 *
 *   to Chrome    { type, clientId, sequenceNumber, timeoutMillis, message }
 *     v2_message   message = { type: 'LOAD' | 'SEEK' | 'PLAY' | 'PAUSE' |
 *                              'SET_VOLUME' | 'STOP', sessionId, ... }
 *     app_message  message = { sessionId, namespaceName, message }
 *   from Chrome  receiver_action, new_session, update_session,
 *                v2_message (MEDIA_STATUS and replies), app_message, error
 *
 * The device list never reaches the page or the extension: Chrome draws the
 * picker, and all that comes back is the device that was chosen.
 */
(() => {
  const root = (globalThis.VelocityPlayer = globalThis.VelocityPlayer || {});
  const core = root.core;

  const MEDIA_NAMESPACE = 'urn:x-cast:com.google.cast.media';
  const LAUNCH_TIMEOUT_MS = 60000;
  const SESSION_TIMEOUT_MS = LAUNCH_TIMEOUT_MS + 10000;
  const REQUEST_TIMEOUT_MS = 30000;

  const MESSAGES = {
    unsupported: 'Casting needs a secure (https) page',
    blocked: 'This embedded player does not allow casting from inside its frame',
    gesture: 'Click the video once, then try casting again',
    noDevice: 'Chrome found no cast device. Check that it is on and on the same network.',
    busy: 'Casting is already starting',
    launch: 'The device did not start its player',
    load: 'The device could not load this video. The site probably only lets its own pages fetch it.',
    lost: 'Lost the connection to the cast device',
    fallback: 'Could not start casting'
  };

  // Chrome HTML-escapes the device name before handing it over.
  function unescapeName(value) {
    return String(value || '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&');
  }

  function createCastSender({ onChange, api = globalThis, clientId, now = () => Date.now() } = {}) {
    // The SDK uses a string of digits; Chrome also uses it as the sender id
    // on the wire, so keep to the same shape.
    const id = clientId || `${now()}${Math.floor(Math.random() * 1e6)}`;

    let request = null;
    let requestCtor = null;
    let requestError = null;
    let availability = null; // null: not asked, 'pending', or the PresentationAvailability
    let devices = false;

    // idle -> picking (Chrome's device picker is open) -> launching (the app
    // is starting on the device) -> ready (session up, nothing loaded yet)
    // -> casting
    let phase = 'idle';
    let connection = null;
    let listeners = null;
    let session = null;
    let deviceName = '';
    let status = null;
    let statusAt = 0;
    let sequence = 0;
    let sessionWaiter = null;
    // The speed the device is set to. Kept apart from the status, because a
    // device reports a speed of 0 whenever it stalls to buffer.
    let speed = 1;
    // A volume just asked for, and when: the device confirms a moment later,
    // and until then its older reports still carry the previous level.
    let volumeWanted = null;
    let requestBase = 500000000 + Math.floor(Math.random() * 100000000);
    const pending = new Map();

    // The last messages exchanged with Chrome, in a few words each, for
    // working out what happened when a cast goes wrong. No addresses.
    const trace = [];
    function note(direction, envelope) {
      let inner = envelope.message && typeof envelope.message === 'object' ? envelope.message : {};
      if (envelope.type === 'app_message' && inner.message !== undefined) {
        inner = parseInner(inner.message) || {};
      }
      const entry = { at: now(), dir: direction, type: envelope.type };
      if (typeof envelope.sequenceNumber === 'number') {
        entry.seq = envelope.sequenceNumber;
      }
      for (const key of ['type', 'action', 'reason', 'detailedErrorCode', 'code', 'description']) {
        if (inner[key] !== undefined && inner[key] !== null) {
          entry[key === 'type' ? 'sub' : key] = inner[key];
        }
      }
      const volume = inner.receiver && inner.receiver.volume;
      if (volume && typeof volume.level === 'number') {
        Object.assign(entry, { volume: volume.level, muted: !!volume.muted });
      }
      const media = Array.isArray(inner.status) ? inner.status[0] : null;
      if (media) {
        Object.assign(entry, { state: media.playerState, time: media.currentTime, rate: media.playbackRate });
        if (media.idleReason) {
          entry.idle = media.idleReason;
        }
      }
      trace.push(entry);
      if (trace.length > 80) {
        trace.shift();
      }
    }

    function parseInner(value) {
      if (typeof value !== 'string') {
        return value && typeof value === 'object' ? value : null;
      }
      try {
        return JSON.parse(value);
      } catch (_error) {
        return null;
      }
    }

    function notify(type, detail) {
      if (onChange) {
        try {
          onChange(type, detail);
        } catch (error) {
          console.warn('Velocity Player: cast listener failed', error);
        }
      }
    }

    function setPhase(next) {
      if (phase !== next) {
        phase = next;
        notify('phase', next);
      }
    }

    // -------------------------------------------------------------------------
    // The request, and whether Chrome knows of a device for it
    // -------------------------------------------------------------------------

    function getRequest() {
      const Ctor = api.PresentationRequest;
      if ((request || requestError) && Ctor === requestCtor) {
        return request;
      }
      requestCtor = Ctor;
      request = null;
      requestError = null;
      availability = null;
      devices = false;
      if (typeof Ctor !== 'function' || api.isSecureContext === false) {
        requestError = { message: MESSAGES.unsupported };
        return null;
      }
      const url = `cast:${core.CAST_APP_ID}?clientId=${id}`
        + '&autoJoinPolicy=tab_and_origin_scoped&defaultActionPolicy=create_session'
        + `&launchTimeout=${LAUNCH_TIMEOUT_MS}`;
      try {
        request = new Ctor(url);
      } catch (error) {
        // A sandboxed frame without "allow-presentation".
        requestError = { message: error && error.name === 'SecurityError' ? MESSAGES.blocked : MESSAGES.unsupported };
      }
      return request;
    }

    function isSupported() {
      return !!getRequest();
    }

    // Asks Chrome to keep this frame told whether a device that can run the
    // player app is known. Chrome on macOS only starts looking for devices
    // once the user has opened a cast dialog, so "none" can also mean "not
    // looked yet"; begin() works either way.
    function watchDevices() {
      const current = getRequest();
      if (!current || availability !== null) {
        return;
      }
      availability = 'pending';
      let asking;
      try {
        asking = current.getAvailability();
      } catch (_error) {
        return;
      }
      Promise.resolve(asking).then((result) => {
        availability = result;
        const update = () => {
          const value = !!result.value;
          if (value !== devices) {
            devices = value;
            notify('devices', value);
          }
        };
        result.addEventListener('change', update);
        update();
      }, () => {});
    }

    // -------------------------------------------------------------------------
    // Starting a session
    // -------------------------------------------------------------------------

    function failure(error) {
      const name = error && error.name;
      const detail = error ? `${name}: ${error.message}` : '';
      if (name === 'NotAllowedError' || name === 'AbortError') {
        // The user closed Chrome's picker.
        return { ok: false, dismissed: true, detail };
      }
      const message = {
        InvalidAccessError: MESSAGES.gesture,
        NotFoundError: MESSAGES.noDevice,
        SecurityError: MESSAGES.blocked
      }[name] || MESSAGES.fallback;
      return { ok: false, message, detail };
    }

    // Opens Chrome's device picker. Has to be called synchronously from a
    // click or key press. Resolves once the player app is running on the
    // chosen device: { ok: true, deviceName }, or { ok: false, message } /
    // { ok: false, dismissed: true }.
    function begin() {
      if (phase !== 'idle') {
        return Promise.resolve({ ok: false, message: MESSAGES.busy });
      }
      const current = getRequest();
      if (!current) {
        return Promise.resolve({ ok: false, message: requestError.message });
      }

      let starting;
      try {
        starting = current.start();
      } catch (error) {
        return Promise.resolve(failure(error));
      }
      setPhase('picking');

      return Promise.resolve(starting).then(
        (opened) => attach(opened),
        (error) => {
          setPhase('idle');
          return failure(error);
        }
      );
    }

    function attach(opened) {
      connection = opened;
      listeners = new AbortController();
      const options = { signal: listeners.signal };
      opened.addEventListener('message', onMessage, options);
      opened.addEventListener('close', (event) => end(event && event.reason === 'error' ? 'error' : 'closed'), options);
      opened.addEventListener('terminate', () => end('stopped'), options);
      setPhase('launching');

      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          sessionWaiter = null;
          end('timeout');
          resolve({ ok: false, message: MESSAGES.launch });
        }, SESSION_TIMEOUT_MS);
        sessionWaiter = (result) => {
          clearTimeout(timer);
          sessionWaiter = null;
          resolve(result);
        };
      });
    }

    // -------------------------------------------------------------------------
    // Messages from Chrome
    // -------------------------------------------------------------------------

    function onMessage(event) {
      let envelope;
      try {
        envelope = JSON.parse(event.data);
      } catch (_error) {
        return;
      }
      if (!envelope || typeof envelope !== 'object') {
        return;
      }
      note('in', envelope);
      const body = envelope.message;

      switch (envelope.type) {
        case 'receiver_action':
          if (body && body.receiver) {
            deviceName = unescapeName(body.receiver.friendlyName) || deviceName;
          }
          if (body && body.action === 'stop') {
            end('stopped');
          }
          break;

        case 'new_session':
          if (body && body.sessionId) {
            session = body;
            deviceName = unescapeName(body.receiver && body.receiver.friendlyName) || deviceName;
            setPhase('ready');
            if (sessionWaiter) {
              sessionWaiter({ ok: true, deviceName });
            }
          }
          break;

        case 'update_session':
          if (session && body && body.sessionId === session.sessionId) {
            session = { ...session, ...body };
            notify('status');
          }
          break;

        case 'v2_message':
          if (body && body.type === 'MEDIA_STATUS') {
            applyStatus(body);
          }
          // An empty reply is Chrome saying "done".
          settle(envelope.sequenceNumber, body || { type: 'OK' });
          break;

        case 'app_message':
          if (!body) {
            settle(envelope.sequenceNumber, { type: 'OK' });
          } else if (body.namespaceName === MEDIA_NAMESPACE) {
            const inner = parseInner(body.message);
            if (inner && inner.type === 'MEDIA_STATUS') {
              applyStatus(inner);
            }
          }
          break;

        case 'error': {
          const error = { type: 'ERROR', code: body && body.code, description: body && body.description };
          if (!settle(envelope.sequenceNumber, error) && sessionWaiter) {
            // The app did not launch.
            const waiter = sessionWaiter;
            sessionWaiter = null;
            end('error');
            waiter({
              ok: false,
              message: error.code === 'receiver_unavailable' ? MESSAGES.noDevice : MESSAGES.launch,
              detail: `${error.code || ''} ${error.description || ''}`.trim()
            });
          }
          break;
        }

        default:
          break;
      }
    }

    function applyStatus(body) {
      const entry = Array.isArray(body.status) ? body.status[0] : null;
      if (!entry) {
        // An empty list: the device has no media loaded any more.
        if (status) {
          status = null;
          notify('status');
        }
        return;
      }
      // Updates can leave out what did not change (the media description).
      const same = !!status && status.mediaSessionId === entry.mediaSessionId;
      status = same ? { ...status, ...entry } : { ...entry };
      statusAt = now();
      const reported = Number(entry.playbackRate);
      if (reported > 0) {
        speed = reported;
      } else if (!same) {
        speed = 1;
      }
      notify('status');
      if (phase === 'casting' && entry.playerState === 'IDLE' && entry.idleReason) {
        // FINISHED, ERROR, CANCELLED or INTERRUPTED
        notify('idle', entry.idleReason);
      }
    }

    function settle(number, reply) {
      const waiter = typeof number === 'number' ? pending.get(number) : null;
      if (!waiter) {
        return false;
      }
      pending.delete(number);
      clearTimeout(waiter.timer);
      waiter.resolve(reply);
      return true;
    }

    // -------------------------------------------------------------------------
    // Messages to Chrome
    // -------------------------------------------------------------------------

    function post(type, body) {
      if (!connection || !session || connection.state !== 'connected') {
        return Promise.resolve({ type: 'DISCONNECTED' });
      }
      const number = ++sequence;
      const envelope = { type, message: body, sequenceNumber: number, timeoutMillis: 0, clientId: id };
      note('out', envelope);
      try {
        connection.send(JSON.stringify(envelope));
      } catch (_error) {
        return Promise.resolve({ type: 'DISCONNECTED' });
      }
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(number);
          resolve({ type: 'TIMEOUT' });
        }, REQUEST_TIMEOUT_MS);
        pending.set(number, { resolve, timer });
      });
    }

    // A command for the player app, relayed by Chrome on the media channel.
    function media(type, fields = {}) {
      return post('v2_message', { type, sessionId: session && session.sessionId, ...fields });
    }

    function mediaSessionId() {
      return status && typeof status.mediaSessionId === 'number' ? status.mediaSessionId : null;
    }

    // Tells the device what to play. `info` is a Cast media description (see
    // core.castMediaInfo). Resolves { ok } once the device has accepted it.
    // Leave currentTime out for a live stream: the device then joins it live.
    async function load(info, { currentTime, autoplay = true } = {}) {
      if (phase !== 'ready' && phase !== 'casting') {
        return { ok: false, message: MESSAGES.fallback };
      }
      const reply = await media('LOAD', {
        media: info,
        autoplay,
        ...(Number.isFinite(currentTime) ? { currentTime: Math.max(0, currentTime) } : {})
      });
      if (reply.type === 'MEDIA_STATUS' && mediaSessionId() !== null) {
        setPhase('casting');
        return { ok: true };
      }
      const lost = reply.type === 'DISCONNECTED';
      return {
        ok: false,
        message: lost ? MESSAGES.lost : MESSAGES.load,
        detail: [reply.type, reply.reason, reply.detailedErrorCode, reply.code].filter((part) => part !== undefined).join(' ')
      };
    }

    function command(type, fields) {
      const target = mediaSessionId();
      if (phase !== 'casting' || target === null) {
        return Promise.resolve({ type: 'NO_MEDIA' });
      }
      return media(type, { mediaSessionId: target, ...fields });
    }

    function seekTo(time) {
      const target = Math.max(0, Number(time) || 0);
      if (status) {
        // Show the new position at once; the device confirms with a status.
        status = { ...status, currentTime: target };
        statusAt = now();
      }
      return command('SEEK', { currentTime: target });
    }

    const play = () => command('PLAY');
    const pause = () => command('PAUSE');

    // Chrome relays a fixed set of media commands and playback speed is not
    // among them, so this one goes to the player as a plain message on the
    // media channel. The device answers with a status carrying the speed it
    // actually took.
    function setRate(rate) {
      const target = mediaSessionId();
      if (phase !== 'casting' || target === null) {
        return Promise.resolve({ type: 'NO_MEDIA' });
      }
      // Counted at once, so that quick presses add up; the device's next
      // status replaces it with the speed it really took.
      speed = rate;
      return post('app_message', {
        sessionId: session.sessionId,
        namespaceName: MEDIA_NAMESPACE,
        // Request ids on this channel are otherwise handed out by Chrome,
        // counting up from 1; these start far away from those.
        message: { type: 'SET_PLAYBACK_RATE', mediaSessionId: target, playbackRate: rate, requestId: (requestBase += 1) }
      });
    }

    // The device's own volume, 0 to 1. Only the level is sent, so a muted
    // device stays muted.
    function setDeviceVolume(level) {
      const value = core.clamp(Number(level) || 0, 0, 1);
      volumeWanted = { level: value, at: now() };
      return media('SET_VOLUME', { volume: { level: value } });
    }

    // -------------------------------------------------------------------------
    // Ending
    // -------------------------------------------------------------------------

    // Stops the player on the device and closes the session.
    function stop() {
      if (phase === 'idle' || phase === 'picking') {
        return;
      }
      const closing = connection;
      if (session && closing && closing.state === 'connected') {
        media('STOP');
      }
      end('stopped');
      try {
        closing.terminate();
      } catch (_error) {}
    }

    function end(reason) {
      if (phase === 'idle') {
        return;
      }
      const last = getStatus();
      if (listeners) {
        listeners.abort();
        listeners = null;
      }
      for (const waiter of pending.values()) {
        clearTimeout(waiter.timer);
        waiter.resolve({ type: 'DISCONNECTED' });
      }
      pending.clear();
      connection = null;
      session = null;
      status = null;
      speed = 1;
      volumeWanted = null;
      const waiter = sessionWaiter;
      setPhase('idle');
      notify('ended', { reason, last });
      if (waiter) {
        waiter({ ok: false, message: reason === 'stopped' ? MESSAGES.launch : MESSAGES.lost, detail: reason });
      }
    }

    // -------------------------------------------------------------------------

    const VOLUME_HOLD_MS = 2500;

    function getStatus() {
      // Playing, and not stalled to buffer (which it reports as a speed of 0).
      const moving = !!status && status.playerState === 'PLAYING' && Number(status.playbackRate) !== 0;
      const base = (status && Number(status.currentTime)) || 0;
      const reported = (session && session.receiver && session.receiver.volume) || null;
      let volume = reported && typeof reported.level === 'number' ? reported.level : null;
      if (volume !== null && volumeWanted && now() - volumeWanted.at < VOLUME_HOLD_MS) {
        volume = volumeWanted.level;
      }
      return {
        phase,
        deviceName,
        playerState: status ? status.playerState : null,
        // The device reports its position now and then; in between, count on.
        currentTime: moving ? base + ((now() - statusAt) / 1000) * speed : base,
        rate: speed,
        volume
      };
    }

    return {
      isSupported,
      watchDevices,
      hasDevices: () => devices,
      begin,
      load,
      seekTo,
      play,
      pause,
      setRate,
      setDeviceVolume,
      stop,
      getStatus,
      getTrace: () => trace.map((entry) => ({ ...entry })),
      isActive: () => phase !== 'idle'
    };
  }

  root.castSender = { createCastSender, MESSAGES, MEDIA_NAMESPACE };
})();
