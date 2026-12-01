// ==========================================
// 1. STATE & CONFIGURATION
// ==========================================
const $ = (id) => document.getElementById(id);

let ws;
let myId;
let roomCode;
let myName;

// Media streams
let localCam = null;
let localMic = null;
let screen = null;

// WebRTC & Room tracking
let peers = new Map();
let people = new Map();
let signalChains = new Map();

// Connection & UI state
let toastTimer;
let retryTimer;
let connectTimer;
let active = false;
let joinedOnce = false;
let refreshRejoin = false;
let retry = 0;
let movieAudioMuted = false;
let movieAudioBlocked = false;

let rtcConfig = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ]
};


// ==========================================
// 2. HELPER FUNCTIONS
// ==========================================
function toast(message) {
  $('toast').textContent = message;
  $('toast').classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.add('hidden'), 4500);
}

function send(message) {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

// Escape HTML characters to prevent XSS
function esc(str) {
  const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(str).replace(/[&<>"']/g, (char) => map[char]);
}

// Generate a random 6-character room code
function generateCode() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(bytes, (x) => chars[x % 32]).join('');
}

function setConnectionLabel(text) {
  $('connection-status').textContent = text;
}


// ==========================================
// 3. LANDING, SESSION RESTORE & ROOM ENTRY
// ==========================================
const initialCode = new URLSearchParams(location.search).get('room');
if (initialCode) {
  $('code').value = initialCode.toUpperCase();
}

$('create').onclick = () => enterRoom(generateCode());
$('join').onclick = () => enterRoom($('code').value);
$('code').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('join').click();
});

// sessionStorage is scoped to this browser tab and survives reloads,
// but is cleared when leaving the room.
try {
  const saved = JSON.parse(sessionStorage.getItem('movieNightSession') || 'null');
  if (
    saved &&
    initialCode &&
    saved.room === initialCode.toUpperCase() &&
    typeof saved.name === 'string' &&
    saved.name.trim()
  ) {
    refreshRejoin = true;
    $('name').value = saved.name;
    $('code').value = saved.room;
    enterRoom(saved.room);
  }
} catch (e) {
  console.warn('Unable to restore room session', e);
}

async function enterRoom(codeInput) {
  myName = $('name').value.trim();
  const cleanCode = codeInput.toUpperCase().replace(/[^A-Z0-9]/g, '');

  if (!myName) {
    $('join-error').textContent = 'Please enter your name first.';
    $('name').focus();
    return;
  }
  if (cleanCode.length < 4) {
    $('join-error').textContent = 'Enter a room code of at least 4 characters.';
    return;
  }
  if (active) return;

  active = true;
  roomCode = cleanCode;
  $('join-error').textContent = 'Connecting…';

  // Fetch custom TURN/STUN config if available
  try {
    const response = await fetch('/config', { cache: 'no-store' });
    if (response.ok) {
      rtcConfig = await response.json();
    }
  } catch (e) {
    console.warn('Using default STUN configuration', e);
  }

  connectWebSocket();
}


// ==========================================
// 4. WEBSOCKET CONNECTION & SIGNALING
// ==========================================
function connectWebSocket() {
  if (!active) return;
  clearTimeout(retryTimer);

  const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
  const socket = new WebSocket(`${protocol}://${location.host}`);
  ws = socket;

  // Timeout if connection takes longer than 15 seconds
  connectTimer = setTimeout(() => {
    if (socket.readyState !== WebSocket.OPEN) socket.close();
  }, 15000);

  socket.onopen = () => {
    clearTimeout(connectTimer);
    send({
      type: 'join',
      room: roomCode,
      name: myName,
      camera: !!localCam,
      mic: !!localMic,
      share: screen?.id || null
    });
  };

  socket.onerror = () => {};

  socket.onclose = () => {
    clearTimeout(connectTimer);
    if (!active || ws !== socket) return;

    setConnectionLabel('RECONNECTING');
    if (!joinedOnce) {
      $('join-error').textContent = 'Connection lost. Retrying…';
    } else {
      toast('Connection lost. Reconnecting automatically…');
    }

    // Exponential backoff for reconnection
    const baseDelay = Math.min(30000, 1000 * (2 ** Math.min(retry++, 5)));
    const jitter = 0.8 + Math.random() * 0.4;
    retryTimer = setTimeout(connectWebSocket, baseDelay * jitter);
  };

  socket.onmessage = async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    switch (msg.type) {
      case 'error':
        active = false;
        clearTimeout(retryTimer);
        $('join-error').textContent = msg.message;
        if (joinedOnce) {
          setConnectionLabel('UNABLE TO REJOIN');
          toast(msg.message + ' Please leave and try again.');
        }
        socket.close();
        break;

      case 'joined': {
        const wasReconnecting = joinedOnce;
        joinedOnce = true;
        retry = 0;

        // Save session so a page refresh in this tab can rejoin automatically
        try {
          sessionStorage.setItem('movieNightSession', JSON.stringify({ room: roomCode, name: myName }));
        } catch (e) {
          console.warn('Could not save session', e);
        }

        // Reset existing peer states
        for (const peerState of peers.values()) peerState.pc.close();
        peers.clear();
        signalChains.clear();
        people.clear();

        myId = msg.id;
        roomCode = msg.room;

        // Add self and existing participants
        people.set(myId, {
          id: myId,
          name: myName,
          camera: !!localCam,
          mic: !!localMic,
          share: screen?.id || null
        });
        for (const p of msg.participants) people.set(p.id, p);

        // Switch from landing page to room UI
        $('landing').classList.add('hidden');
        $('room').classList.remove('hidden');
        $('room-code').textContent = roomCode;
        $('header-code').textContent = roomCode;
        history.replaceState(null, '', `?room=${roomCode}`);
        setConnectionLabel('YOUR SCREENING ROOM');

        renderPeople();
        renderScreen();

        // Connect WebRTC to all existing participants
        for (const p of msg.participants) makePeer(p.id);

        if (wasReconnecting) {
          toast('Reconnected to your room. Restoring connections…');
        } else if (refreshRejoin) {
          toast('Welcome back! Turn your camera and mic back on, and restart screen sharing if needed.');
          refreshRejoin = false;
        }
        break;
      }

      case 'peer-joined':
        people.set(msg.peer.id, msg.peer);
        makePeer(msg.peer.id);
        renderPeople();
        toast(`${msg.peer.name} joined the room`);
        break;

      case 'peer-left': {
        const person = people.get(msg.id);
        peers.get(msg.id)?.pc.close();
        peers.delete(msg.id);
        signalChains.delete(msg.id);
        people.delete(msg.id);
        renderPeople();
        renderScreen();
        if (person) toast(`${person.name} left the room`);
        break;
      }

      case 'signal': {
        // Queue WebRTC signals sequentially per peer
        const previous = signalChains.get(msg.from) || Promise.resolve();
        const next = previous
          .then(() => handleSignal(msg.from, msg.data))
          .catch(console.error);
        signalChains.set(msg.from, next);
        break;
      }

      case 'status': {
        const person = people.get(msg.id);
        if (person) {
          person.camera = msg.camera;
          person.mic = msg.mic;
          renderPeople();
        }
        break;
      }

      case 'share': {
        const person = people.get(msg.id);
        if (person) {
          const oldStreamId = person.share;
          person.share = msg.streamId;
          if (oldStreamId && oldStreamId !== msg.streamId) {
            peers.get(msg.id)?.streams.delete(oldStreamId);
          }
          renderScreen();
          renderPeople();
          if (msg.streamId) toast(`${person.name} is sharing their screen`);
        }
        break;
      }

      case 'chat':
        addMessage(msg);
        break;

      case 'reaction':
        floatReaction(msg.emoji, msg.name);
        break;
    }
  };
}

// Reconnect immediately if internet comes back online
window.addEventListener('online', () => {
  if (active && ws?.readyState !== WebSocket.OPEN) {
    clearTimeout(retryTimer);
    connectWebSocket();
  }
});


// ==========================================
// 5. WEBRTC PEER CONNECTIONS (Perfect Negotiation)
// ==========================================
function makePeer(id) {
  if (peers.has(id)) return peers.get(id);

  const pc = new RTCPeerConnection(rtcConfig);
  const state = {
    pc,
    polite: myId > id,
    makingOffer: false,
    ignoreOffer: false,
    settingAnswer: false,
    streams: new Map(),
    senders: []
  };
  peers.set(id, state);

  pc.onicecandidate = ({ candidate }) => {
    if (candidate) send({ type: 'signal', to: id, data: { candidate } });
  };

  pc.onnegotiationneeded = async () => {
    try {
      state.makingOffer = true;
      await pc.setLocalDescription();
      send({ type: 'signal', to: id, data: { description: pc.localDescription } });
    } catch (e) {
      console.error(e);
    } finally {
      state.makingOffer = false;
    }
  };

  pc.ontrack = (event) => {
    const stream = event.streams[0];
    if (!stream) return;

    state.streams.set(stream.id, stream);
    event.track.onended = () => {
      renderPeople();
      renderScreen();
    };
    renderPeople();
    renderScreen();
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') {
      toast('A media connection was interrupted. Trying to restore it…');
      if (ws?.readyState === WebSocket.OPEN) pc.restartIce();
    } else if (pc.connectionState === 'disconnected') {
      setTimeout(() => {
        if (pc.connectionState === 'disconnected' && ws?.readyState === WebSocket.OPEN) {
          pc.restartIce();
        }
      }, 8000);
    }
  };

  // Attach any active local media tracks
  for (const stream of [localCam, localMic, screen]) {
    if (stream) {
      for (const track of stream.getTracks()) {
        state.senders.push({ stream, track, sender: pc.addTrack(track, stream) });
      }
    }
  }

  return state;
}

async function handleSignal(id, data) {
  const state = peers.get(id) || makePeer(id);
  const pc = state.pc;

  try {
    if (data.description) {
      const readyForOffer = !state.makingOffer && (pc.signalingState === 'stable' || state.settingAnswer);
      const offerCollision = data.description.type === 'offer' && !readyForOffer;

      state.ignoreOffer = !state.polite && offerCollision;
      if (state.ignoreOffer) return;

      state.settingAnswer = data.description.type === 'answer';
      await pc.setRemoteDescription(data.description);
      state.settingAnswer = false;

      if (data.description.type === 'offer') {
        await pc.setLocalDescription();
        send({ type: 'signal', to: id, data: { description: pc.localDescription } });
      }
    } else if (data.candidate) {
      try {
        await pc.addIceCandidate(data.candidate);
      } catch (e) {
        if (!state.ignoreOffer) throw e;
      }
    }
  } catch (e) {
    console.error('WebRTC', e);
  }
}


// ==========================================
// 6. LOCAL MEDIA CONTROLS (Camera, Mic, Screen)
// ==========================================
function addStream(stream) {
  for (const { pc, senders } of peers.values()) {
    for (const track of stream.getTracks()) {
      senders.push({ stream, track, sender: pc.addTrack(track, stream) });
    }
  }
}

function removeStream(stream) {
  if (!stream) return;
  for (const state of peers.values()) {
    const matching = state.senders.filter((x) => x.stream === stream);
    for (const item of matching) {
      try {
        state.pc.removeTrack(item.sender);
      } catch {}
    }
    state.senders = state.senders.filter((x) => x.stream !== stream);
  }
  stream.getTracks().forEach((track) => track.stop());
}

function updateMediaStatus() {
  const me = people.get(myId);
  if (!me) return;

  me.camera = !!localCam;
  me.mic = !!localMic;
  send({ type: 'status', camera: me.camera, mic: me.mic });

  $('camera').classList.toggle('active', me.camera);
  $('camera').querySelector('span').textContent = me.camera ? 'Camera on' : 'Camera off';

  $('mic').classList.toggle('active', me.mic);
  $('mic').querySelector('span').textContent = me.mic ? 'Mic on' : 'Mic off';

  renderPeople();
}

$('camera').onclick = async () => {
  if (localCam) {
    removeStream(localCam);
    localCam = null;
  } else {
    try {
      localCam = await navigator.mediaDevices.getUserMedia({ video: true });
      addStream(localCam);
    } catch {
      toast('Camera unavailable or permission denied. Check your browser settings.');
    }
  }
  updateMediaStatus();
};

$('mic').onclick = async () => {
  if (localMic) {
    removeStream(localMic);
    localMic = null;
  } else {
    try {
      localMic = await navigator.mediaDevices.getUserMedia({ audio: true });
      addStream(localMic);
    } catch {
      toast('Microphone unavailable or permission denied. Check your browser settings.');
    }
  }
  updateMediaStatus();
};

async function toggleScreenShare() {
  if (screen) {
    stopScreenShare();
    return;
  }
  if (!navigator.mediaDevices?.getDisplayMedia) {
    toast('Screen sharing is not supported in this browser. Try Chrome or Edge on desktop.');
    return;
  }

  try {
    screen = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 24, max: 30 }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: true
    });

    const currentScreen = screen;
    screen.getVideoTracks()[0].onended = () => {
      if (screen === currentScreen) stopScreenShare();
    };

    people.get(myId).share = screen.id;
    send({ type: 'share', streamId: screen.id });
    addStream(screen);

    $('share').classList.add('active');
    $('share').querySelector('span').textContent = 'Stop sharing';
    renderScreen();

    if (!screen.getAudioTracks().length) {
      toast('No screen audio shared. To share movie sound, select a browser tab and enable tab audio.');
    }
  } catch (e) {
    if (e.name !== 'NotAllowedError') {
      toast('Could not share your screen. Try a supported desktop browser.');
    }
  }
}

function stopScreenShare() {
  if (!screen) return;
  const oldScreen = screen;
  screen = null;

  people.get(myId).share = null;
  send({ type: 'share', streamId: null });
  removeStream(oldScreen);

  $('share').classList.remove('active');
  $('share').querySelector('span').textContent = 'Share screen';
  renderScreen();
}

$('share').onclick = toggleScreenShare;
$('stage-share').onclick = toggleScreenShare;


// ==========================================
// 7. UI RENDERING (Participants & Screen Stage)
// ==========================================
function renderPeople() {
  const box = $('participants');
  box.innerHTML = '';

  $('people-count').textContent = `${people.size} ${people.size === 1 ? 'person' : 'people'} here`;
  $('people-badge').textContent = String(people.size).padStart(2, '0');

  for (const person of people.values()) {
    const div = document.createElement('div');
    div.className = 'person';

    // Find camera stream (excluding screen share stream)
    const stream = person.id === myId
      ? localCam
      : [...(peers.get(person.id)?.streams.values() || [])].find(
          (s) => s.id !== person.share && s.getVideoTracks().some((t) => t.readyState === 'live')
        );

    div.innerHTML = `
      <div class="initial">${esc(person.name[0]?.toUpperCase() || '?')}</div>
      <span class="person-name">${esc(person.name)}${person.id === myId ? ' (you)' : ''}</span>
      <span class="person-mic">${person.mic ? '🎙' : '◌'}</span>
    `;

    if (stream && person.camera) {
      const video = document.createElement('video');
      video.autoplay = true;
      video.playsInline = true;
      video.muted = true;
      video.srcObject = stream;
      div.prepend(video);
    }

    box.append(div);
  }

  // Render remote microphone audio elements
  const audioHolder = $('remote-audio');
  const wantedAudio = new Map();

  for (const person of people.values()) {
    if (person.id === myId) continue;
    const state = peers.get(person.id);
    if (state) {
      for (const stream of state.streams.values()) {
        if (stream.id !== person.share && stream.getAudioTracks().some((t) => t.readyState === 'live')) {
          wantedAudio.set(`${person.id}:${stream.id}`, stream);
        }
      }
    }
  }

  for (const el of [...audioHolder.children]) {
    if (!wantedAudio.has(el.dataset.key)) el.remove();
  }

  for (const [key, stream] of wantedAudio) {
    let el = [...audioHolder.children].find((x) => x.dataset.key === key);
    if (!el) {
      el = document.createElement('audio');
      el.autoplay = true;
      el.dataset.key = key;
      el.srcObject = stream;
      audioHolder.append(el);
    }
  }
}

function updateMovieAudioButton() {
  const btn = $('movie-audio');
  btn.classList.toggle('needs-action', movieAudioBlocked);

  if (movieAudioBlocked) {
    btn.textContent = '▶ Enable movie audio';
    btn.setAttribute('aria-label', 'Enable movie audio');
  } else if (movieAudioMuted) {
    btn.textContent = '🔇 Movie audio off';
    btn.setAttribute('aria-label', 'Unmute movie audio');
  } else {
    btn.textContent = '🔊 Movie audio on';
    btn.setAttribute('aria-label', 'Mute movie audio');
  }
}

function renderScreen() {
  const sharer = [...people.values()].find(
    (p) => p.share && (p.id === myId ? screen : peers.get(p.id)?.streams.has(p.share))
  );
  const stream = sharer && (sharer.id === myId ? screen : peers.get(sharer.id)?.streams.get(sharer.share));

  const video = $('screen-video');
  const isOwn = sharer?.id === myId;

  $('stage-empty').classList.toggle('hidden', !!stream);
  video.classList.toggle('hidden', !stream);
  $('screen-label').classList.toggle('hidden', !stream);
  $('movie-audio').classList.toggle('hidden', !stream || isOwn);
  $('fullscreen').classList.toggle('hidden', !stream);

  if (stream) {
    const streamChanged = video.srcObject !== stream;
    video.muted = isOwn || movieAudioMuted;
    video.volume = 1;

    if (streamChanged) {
      movieAudioBlocked = false;
      video.srcObject = stream;
    }

    if (streamChanged || video.paused) {
      const playPromise = video.play();
      if (playPromise?.catch) {
        playPromise.catch(() => {
          if (video.srcObject === stream && !isOwn) {
            movieAudioBlocked = true;
            updateMovieAudioButton();
          }
        });
      }
    }

    $('screen-label').textContent = `●  ${isOwn ? 'You are' : sharer.name + ' is'} sharing`;
    updateMovieAudioButton();
  } else {
    video.srcObject = null;
    movieAudioBlocked = false;
  }
}

$('movie-audio').onclick = async () => {
  const video = $('screen-video');
  if (!video.srcObject) return;

  if (movieAudioBlocked || movieAudioMuted) {
    movieAudioMuted = false;
    video.muted = false;
    try {
      await video.play();
      movieAudioBlocked = false;
    } catch {
      movieAudioBlocked = true;
      toast('Could not start movie audio. Check your browser audio settings.');
    }
  } else {
    movieAudioMuted = true;
    video.muted = true;
  }

  updateMovieAudioButton();

  if (!movieAudioMuted && !video.srcObject.getAudioTracks().some((t) => t.readyState === 'live')) {
    toast('No movie audio track received yet. Ask the presenter to reshare the video tab with tab audio enabled.');
  }
};
// ==========================================
// FULLSCREEN MOVIE VIEWING
// ==========================================
function updateFullscreenButton() {
  const stage = $('stage');
  const button = $('fullscreen');

  const isFullscreen =
    document.fullscreenElement === stage ||
    document.webkitFullscreenElement === stage;

  button.querySelector('span').textContent = isFullscreen
    ? 'Exit full screen'
    : 'Full screen';

  button.setAttribute(
    'aria-label',
    isFullscreen ? 'Exit full screen' : 'Enter full screen'
  );
}

$('fullscreen').onclick = async () => {
  const stage = $('stage');
  const video = $('screen-video');

  try {
    // Exit standard fullscreen if it is already active.
    if (document.fullscreenElement) {
      await document.exitFullscreen();
      return;
    }

    // Exit WebKit fullscreen where supported.
    if (document.webkitFullscreenElement && document.webkitExitFullscreen) {
      document.webkitExitFullscreen();
      return;
    }

    // Standard fullscreen: most desktop browsers and supported mobile browsers.
    if (stage.requestFullscreen) {
      await stage.requestFullscreen();
      return;
    }

    // Older WebKit element fullscreen.
    if (stage.webkitRequestFullscreen) {
      stage.webkitRequestFullscreen();
      return;
    }

    // Some iPhones support native fullscreen on the video element only.
    if (video.webkitEnterFullscreen) {
      video.webkitEnterFullscreen();
      return;
    }

    toast('Full screen is not available in this browser.');
  } catch (error) {
    console.error('Fullscreen error:', error);
    toast('Could not open full screen on this device or browser.');
  }
};

document.addEventListener('fullscreenchange', updateFullscreenButton);
document.addEventListener('webkitfullscreenchange', updateFullscreenButton);

// Hide fullscreen controls after a few seconds of inactivity.
let fullscreenControlsTimer;

function isStageFullscreen() {
  const stage = $('stage');

  return (
    document.fullscreenElement === stage ||
    document.webkitFullscreenElement === stage
  );
}

function showFullscreenControls() {
  const stage = $('stage');

  // Outside fullscreen, controls should always remain visible.
  if (!isStageFullscreen()) {
    stage.classList.remove('controls-hidden');
    clearTimeout(fullscreenControlsTimer);
    return;
  }

  stage.classList.remove('controls-hidden');
  clearTimeout(fullscreenControlsTimer);

  fullscreenControlsTimer = setTimeout(() => {
    if (isStageFullscreen()) {
      stage.classList.add('controls-hidden');
    }
  }, 3000);
}

// Tap on mobile, or move the mouse on desktop, to show controls again.
$('stage').addEventListener('pointerdown', showFullscreenControls);
$('stage').addEventListener('pointermove', showFullscreenControls);

// Start the timer when entering fullscreen and reset when exiting.
document.addEventListener('fullscreenchange', showFullscreenControls);
document.addEventListener('webkitfullscreenchange', showFullscreenControls);

// ==========================================
// 8. CHAT, REACTIONS & ROOM ACTIONS
// ==========================================
function addMessage(msg) {
  document.querySelector('.chat-welcome')?.remove();

  const div = document.createElement('div');
  div.className = 'message';
  const time = new Date(msg.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  div.innerHTML = `
    <strong>${esc(msg.name)}${msg.id === myId ? ' (you)' : ''}</strong>
    <time>${time}</time>
    <p>${esc(msg.text)}</p>
  `;

  $('messages').append(div);

  // Keep max 200 messages in chat history
  while ($('messages').children.length > 200) {
    $('messages').firstElementChild.remove();
  }
  $('messages').scrollTop = $('messages').scrollHeight;
}

function sendChat() {
  const text = $('chat-text').value.trim();
  if (!text) return;

  if (ws?.readyState !== WebSocket.OPEN) {
    toast('Reconnecting. Your message has not been sent.');
    return;
  }

  send({ type: 'chat', text });
  $('chat-text').value = '';
}

$('send-chat').onclick = sendChat;
$('chat-text').onkeydown = (e) => {
  if (e.key === 'Enter') sendChat();
};

$('react').onclick = () => $('reaction-menu').classList.toggle('hidden');
$('reaction-menu').onclick = (e) => {
  if (e.target.tagName === 'BUTTON') {
    send({ type: 'reaction', emoji: e.target.textContent });
    $('reaction-menu').classList.add('hidden');
  }
};

function floatReaction(emoji, name) {
  const div = document.createElement('div');
  div.className = 'floating';
  div.textContent = emoji;
  div.title = name;
  $('reaction-layer').append(div);
  setTimeout(() => div.remove(), 2000);
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    toast(label + ' copied!');
  } catch {
    prompt('Copy this ' + label.toLowerCase() + ':', text);
  }
}

$('copy-link').onclick = () => copyText(`${location.origin}/?room=${roomCode}`, 'Invite link');
$('copy-code').onclick = () => copyText(roomCode, 'Room code');

$('leave').onclick = () => {
  active = false;
  clearTimeout(retryTimer);
  try {
    sessionStorage.removeItem('movieNightSession');
  } catch {}
  ws?.close();
  [localCam, localMic, screen].forEach((stream) => stream?.getTracks().forEach((t) => t.stop()));
  location.href = '/';
};