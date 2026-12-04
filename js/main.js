import {
  generateRoomCode,
  getRoomCodeFromSearch,
  buildInviteUrl
} from './roomCode.js';
import { RoomUI } from './ui.js';
import { RoomSession } from './session.js';

const ui = new RoomUI(document);
let activeSession = null;

async function leaveRoom() {
  if (activeSession) {
    const sessionToClose = activeSession;
    activeSession = null;
    await sessionToClose.destroy();
  }
  const cleanUrl = new URL(window.location.href);
  cleanUrl.search = '';
  window.history.replaceState(null, '', cleanUrl.toString());
  ui.showLobby();
}

async function enterRoom(roomCode, isCreator) {
  if (activeSession) {
    await leaveRoom();
  }
  window.history.replaceState(null, '', buildInviteUrl(window.location.href, roomCode));

  activeSession = new RoomSession({
    roomCode,
    isCreator,
    displayName: ui.getDisplayName(),
    ui,
    onLeave: leaveRoom
  });
  await activeSession.start();
}

ui.initLobby({
  initialCode: getRoomCodeFromSearch(window.location.search),
  onCreate: () => enterRoom(generateRoomCode(), true),
  onJoin: (code) => enterRoom(code, false)
});
