/*
 * A stand-in for Chrome's side of casting: the Presentation API with a
 * "cast:" URL, the Cast media route provider behind it, and a device running
 * the Default Media Receiver.
 *
 * It follows what Chromium does with a client's messages
 * (chrome/browser/media/router/providers/cast/cast_session_client_impl.cc and
 * cast_internal_message_util.cc), including the parts that reject silently:
 * a wrong clientId or sessionId is dropped, a media command of a type Chrome
 * does not relay is dropped, and an app message on a namespace the session
 * does not have gets an error. A sender that gets a message subtly wrong
 * therefore fails here the way it would against the real thing.
 *
 * installFakeCast is self-contained (no outside references) so it can also be
 * injected into a page with chrome.scripting.executeScript.
 */
function installFakeCast(options = {}, target = globalThis) {
  const config = {
    deviceName: 'Test TV',
    devices: true, // whether a device is reported as available
    pick: 'device', // what the user does in the picker: 'device' | 'dismiss' | 'none'
    launch: 'ok', // 'ok' | 'error' (the app does not start)
    load: 'ok', // 'ok' | 'fail' (LOAD_FAILED) | 'error' (accepted, then the player errors)
    requireGesture: false,
    ...options
  };
  const MEDIA_NAMESPACE = 'urn:x-cast:com.google.cast.media';
  // The client names Chrome relays as media requests (IsMediaRequestMessageType).
  const MEDIA_REQUESTS = new Set([
    'EDIT_TRACKS_INFO', 'LOAD', 'MEDIA_GET_STATUS', 'MEDIA_SET_VOLUME', 'PAUSE', 'PLAY', 'PRECACHE',
    'QUEUE_INSERT', 'QUEUE_LOAD', 'QUEUE_REMOVE', 'QUEUE_REORDER', 'QUEUE_UPDATE', 'QUEUE_NEXT',
    'QUEUE_PREV', 'SEEK', 'STOP_MEDIA'
  ]);

  const state = {
    log: [], // everything the sender did, in order
    requests: [],
    receiver: null // the device's player once a session is up
  };
  const record = (entry) => state.log.push(entry);
  const error = (name, message) => Object.assign(new Error(message), { name });
  const later = (fn) => setTimeout(fn, 0);

  class Availability extends EventTarget {
    constructor() {
      super();
      this.value = !!config.devices;
    }
  }

  class Connection extends EventTarget {
    constructor(request) {
      super();
      this.request = request;
      this.state = 'connecting';
      this.id = 'fake-presentation';
      this.url = request.url;
    }

    send(data) {
      if (this.state !== 'connected') {
        throw error('InvalidStateError', 'Presentation connection is disconnected.');
      }
      let message;
      try {
        message = JSON.parse(data);
      } catch (_error) {
        record({ dropped: 'not JSON' });
        return;
      }
      later(() => this.receive(message));
    }

    deliver(type, body, sequenceNumber) {
      if (this.state !== 'connected') {
        return;
      }
      const envelope = { type, message: body === undefined ? null : body, timeoutMillis: 0, clientId: this.request.clientId };
      if (typeof sequenceNumber === 'number') {
        envelope.sequenceNumber = sequenceNumber;
      }
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(envelope) }));
    }

    mediaStatus(sequenceNumber, override = {}) {
      const player = state.receiver;
      this.deliver('v2_message', {
        type: 'MEDIA_STATUS',
        requestId: 1,
        status: player.media ? [{
          mediaSessionId: player.mediaSessionId,
          playerState: player.playerState,
          currentTime: player.currentTime,
          playbackRate: player.playbackRate,
          supportedMediaCommands: 274447,
          volume: { level: 1, muted: false },
          media: player.media,
          ...(player.idleReason ? { idleReason: player.idleReason } : {}),
          ...override
        }] : []
      }, sequenceNumber);
    }

    sessionMessage(type, volume) {
      const player = state.receiver;
      this.deliver(type, {
        sessionId: player.sessionId,
        appId: this.request.appId,
        transportId: 'web-1',
        displayName: 'Default Media Receiver',
        statusText: 'Default Media Receiver',
        namespaces: [{ name: MEDIA_NAMESPACE }, { name: 'urn:x-cast:com.google.cast.cac' }],
        senderApps: [],
        appImages: [],
        receiver: { ...this.receiverInfo(), ...(volume ? { volume } : {}) }
      });
    }

    receiverInfo() {
      return {
        label: 'fake-label',
        // Chrome HTML-escapes the name.
        friendlyName: config.deviceName.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
        capabilities: ['video_out', 'audio_out'],
        volume: state.receiver ? { ...state.receiver.volume } : null,
        isActiveInput: null,
        displayStatus: null,
        receiverType: 'cast'
      };
    }

    // What CastSessionClientImpl::OnMessage does with a client message.
    receive(message) {
      const player = state.receiver;
      if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
        record({ dropped: 'not a cast message' });
        return;
      }
      if (message.clientId !== this.request.clientId) {
        record({ dropped: 'client id mismatch', type: message.type });
        return;
      }
      const body = message.message;
      const scoped = message.type === 'app_message' || message.type === 'v2_message';
      if (scoped && (!body || body.sessionId !== player.sessionId)) {
        record({ dropped: 'session id mismatch', type: message.type });
        return;
      }
      const number = message.sequenceNumber;

      if (message.type === 'client_connect' || message.type === 'leave_session') {
        record({ type: message.type });
        return;
      }

      if (message.type === 'app_message') {
        if (typeof number !== 'number') {
          record({ dropped: 'app message without a sequence number' });
          return;
        }
        if (body.namespaceName !== MEDIA_NAMESPACE) {
          this.deliver('error', { code: 'invalid_parameter', description: `Invalid namespace: ${body.namespaceName}`, details: null }, number);
          return;
        }
        const inner = typeof body.message === 'string' ? JSON.parse(body.message) : body.message;
        record({ type: 'app_message', namespace: body.namespaceName, message: inner });
        this.deliver('app_message', null, number);
        if (inner && inner.type === 'SET_PLAYBACK_RATE' && player.media && inner.mediaSessionId === player.mediaSessionId) {
          // The Default Media Receiver takes 0.5x to 2x.
          player.playbackRate = Math.min(2, Math.max(0.5, Number(inner.playbackRate) || 1));
          // As a real Chromecast does: it stalls to re-buffer and reports a
          // speed of 0 in the meantime, then the speed it took.
          this.mediaStatus(undefined, { playbackRate: 0 });
          later(() => state.receiver && this.mediaStatus());
        }
        return;
      }

      if (message.type !== 'v2_message') {
        record({ dropped: 'unhandled type', type: message.type });
        return;
      }

      const type = body.type;
      if (MEDIA_REQUESTS.has(type)) {
        if (typeof number !== 'number') {
          record({ dropped: 'media request without a sequence number', type });
          return;
        }
        record({ type, body });
        this.mediaRequest(type, body, number);
      } else if (type === 'SET_VOLUME') {
        record({ type, body });
        const previous = { ...player.volume };
        if (body.volume && typeof body.volume.level === 'number') {
          player.volume = { ...player.volume, level: body.volume.level };
        }
        if (body.volume && typeof body.volume.muted === 'boolean') {
          player.volume = { ...player.volume, muted: body.volume.muted };
        }
        this.deliver('v2_message', null, number);
        // As a real Chromecast does: a session update that still carries the
        // old volume arrives before the one with the new volume.
        this.sessionMessage('update_session', previous);
        later(() => state.receiver && this.sessionMessage('update_session'));
      } else if (type === 'STOP') {
        record({ type });
        this.deliver('v2_message', null, number);
        this.deliver('receiver_action', { receiver: this.receiverInfo(), action: 'stop' });
        this.finish('terminate');
      } else {
        // Chrome logs "Unknown v2 message type" and does nothing.
        record({ dropped: 'unknown v2 message type', type });
      }
    }

    mediaRequest(type, body, number) {
      const player = state.receiver;
      if (type === 'LOAD') {
        if (!body.media || typeof body.media.contentId !== 'string' || typeof body.media.contentType !== 'string') {
          this.deliver('v2_message', { type: 'INVALID_REQUEST', requestId: 1, reason: 'INVALID_PARAMS' }, number);
          return;
        }
        if (config.load === 'fail') {
          this.deliver('v2_message', { type: 'LOAD_FAILED', requestId: 1, detailedErrorCode: 104 }, number);
          return;
        }
        player.mediaSessionId += 1;
        player.media = { ...body.media, duration: body.media.duration || 30 };
        player.currentTime = Number(body.currentTime) || 0;
        player.playbackRate = 1;
        player.idleReason = null;
        player.playerState = body.autoplay === false ? 'PAUSED' : 'PLAYING';
        this.mediaStatus(number);
        if (config.load === 'error') {
          later(() => {
            player.playerState = 'IDLE';
            player.idleReason = 'ERROR';
            this.mediaStatus();
          });
        }
        return;
      }

      if (!player.media || body.mediaSessionId !== player.mediaSessionId) {
        this.deliver('v2_message', { type: 'INVALID_REQUEST', requestId: 1, reason: 'INVALID_MEDIA_SESSION_ID' }, number);
        return;
      }
      if (type === 'SEEK') {
        player.currentTime = Number(body.currentTime) || 0;
      } else if (type === 'PLAY') {
        player.playerState = 'PLAYING';
      } else if (type === 'PAUSE') {
        player.playerState = 'PAUSED';
      } else if (type === 'STOP_MEDIA') {
        player.media = null;
      }
      this.mediaStatus(number);
    }

    finish(kind) {
      if (this.state === 'closed' || this.state === 'terminated') {
        return;
      }
      this.state = kind === 'terminate' ? 'terminated' : 'closed';
      state.receiver = null;
      if (kind === 'terminate') {
        this.dispatchEvent(new Event('terminate'));
      } else {
        this.dispatchEvent(Object.assign(new Event('close'), { reason: kind === 'error' ? 'error' : 'closed', message: '' }));
      }
    }

    terminate() {
      record({ call: 'terminate' });
      later(() => this.finish('terminate'));
    }

    close() {
      record({ call: 'close' });
      later(() => this.finish('close'));
    }
  }

  class FakePresentationRequest extends EventTarget {
    constructor(url) {
      super();
      const match = /^cast:([A-Za-z0-9]+)\?(.*)$/.exec(String(url));
      if (!match) {
        throw error('SyntaxError', 'Not a cast: presentation URL');
      }
      const params = new URLSearchParams(match[2]);
      this.url = String(url);
      this.appId = match[1];
      this.clientId = params.get('clientId') || '';
      this.params = Object.fromEntries(params);
      state.requests.push(this);
      record({ call: 'new PresentationRequest', url: this.url });
    }

    getAvailability() {
      record({ call: 'getAvailability' });
      if (!this.availability) {
        this.availability = new Availability();
      }
      return Promise.resolve(this.availability);
    }

    start() {
      const gesture = !!(target.navigator && target.navigator.userActivation && target.navigator.userActivation.isActive);
      record({ call: 'start', gesture });
      if (config.requireGesture && !gesture) {
        return Promise.reject(error('InvalidAccessError', 'PresentationRequest::start() requires user gesture.'));
      }
      if (config.pick === 'dismiss') {
        return Promise.reject(error('NotAllowedError', 'Dialog closed.'));
      }
      if (config.pick === 'none') {
        return Promise.reject(error('NotFoundError', 'No screens found.'));
      }
      if (!this.clientId) {
        // Chrome starts the app, but with no client id there is nobody to talk to.
        return Promise.resolve(new Connection(this));
      }

      const connection = new Connection(this);
      state.connection = connection;
      later(() => {
        connection.state = 'connected';
        connection.dispatchEvent(new Event('connect'));
        if (config.launch === 'error') {
          connection.deliver('error', { code: 'session_error', description: 'Launch failed', details: null });
          return;
        }
        state.receiver = {
          sessionId: 'fake-session-1',
          mediaSessionId: 0,
          media: null,
          playerState: 'IDLE',
          currentTime: 0,
          playbackRate: 1,
          idleReason: null,
          volume: { level: 0.5, muted: false }
        };
        connection.deliver('receiver_action', { receiver: connection.receiverInfo(), action: 'cast' });
        connection.sessionMessage('new_session');
      });
      return Promise.resolve(connection);
    }
  }

  // For tests to drive the device side.
  state.setDevices = (value) => {
    config.devices = !!value;
    for (const request of state.requests) {
      if (request.availability && request.availability.value !== !!value) {
        request.availability.value = !!value;
        request.availability.dispatchEvent(new Event('change'));
      }
    }
  };
  state.setPlayer = (patch) => {
    Object.assign(state.receiver, patch);
    state.connection.mediaStatus();
  };
  state.stopFromDevice = () => {
    state.connection.deliver('receiver_action', { receiver: state.connection.receiverInfo(), action: 'stop' });
    state.connection.finish('terminate');
  };
  state.config = config;

  target.PresentationRequest = FakePresentationRequest;
  target.__fakeCast = state;
  return true;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { installFakeCast };
}
