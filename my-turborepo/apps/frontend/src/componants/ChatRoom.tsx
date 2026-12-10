'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { API_BASE, WS_BASE } from '../lib/config';
import { clearToken, getToken } from '../lib/auth';
import {
  buildShape,
  drawScene,
  parseShape,
  type Shape,
  type Tool,
  MIN_ZOOM,
  MAX_ZOOM,
  clampCamera,
  clampToBoard,
  MAX_PENCIL_POINTS,
} from '../lib/whiteboard';
import {
  LiveKitRoom,
  RoomAudioRenderer,
  VideoTrack,
  useRoomContext,
  useTracks,
  type TrackReference,
  type TrackReferenceOrPlaceholder,
} from '@livekit/components-react';
import { Track } from 'livekit-client';
import '@livekit/components-styles';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Circle,
  Copy,
  Hand,
  LogOut,
  Mic,
  MicOff,
  Pencil,
  Redo2,
  Slash,
  Square,
  Undo2,
  Users,
  Video,
  VideoOff,
  Volume2,
  VolumeX,
} from 'lucide-react';

type RoomInfo = {
  id: number;
  slug: string;
  createdAt: string;
  admin: {
    id: string;
    username: string | null;
    name: string;
  };
};

type StoredMessage = {
  id: number;
  message: string;
};

type SocketMessage = {
  type?: string;
  id?: number;
  roomId?: number;
  message?: string;
  shapeId?: string;
};

type JoinRoomNavState = {
  cameraOn?: boolean;
  micOn?: boolean;
};

// ── Floating participant panel sizing ────────────────────────────────────
const PANEL_MIN_WIDTH = 220;
const PANEL_MAX_WIDTH = 640;
const PANEL_MIN_HEIGHT = 90;
const PANEL_MAX_HEIGHT = 380;
const PANEL_DEFAULT_WIDTH = 320;
const PANEL_DEFAULT_HEIGHT = 160;
const PANEL_VIEWPORT_MARGIN = 14;
const PANEL_HEADER_HEIGHT = 34; // 32px header + borders
// On phones the panel starts below the room pill instead of covering it.
const MOBILE_BREAKPOINT = 640;
const PANEL_MOBILE_TOP = 58;
// Each video tile gets at least this much width; the panel shows as many as fit.
const TILE_MIN_WIDTH = 110;
const TILE_GAP = 8;
const PANEL_BODY_PADDING = 16;

// ── Touchpad / wheel feel ───────────────────────────────────────────────
// Pan: board pixels moved per pixel of two-finger scroll (1 = follows the fingers exactly).
const WHEEL_PAN_SPEED = 1;
// Zoom (touchpad pinch, Ctrl+wheel): higher = faster. A mouse-wheel notch zooms ~14%,
// a touchpad pinch zooms smoothly in small steps.
const WHEEL_ZOOM_SPEED = 0.006;
const WHEEL_ZOOM_MAX_STEP = 25;

// Drawing tools plus the hand (pan) tool, which only moves the view.
type BoardTool = Tool | 'hand';

type PanelPosition = { x: number; y: number };
type PanelSize = { width: number; height: number };
type Camera = { x: number; y: number; zoom: number };

// Keep the panel inside the screen: never wider than the viewport, never taller than half of it.
function fitPanelSize(size: PanelSize): PanelSize {
  if (typeof window === 'undefined') return size;
  const maxWidth = Math.min(PANEL_MAX_WIDTH, window.innerWidth - PANEL_VIEWPORT_MARGIN * 2);
  const maxHeight = Math.max(PANEL_MIN_HEIGHT, Math.min(PANEL_MAX_HEIGHT, window.innerHeight * 0.5));
  const width = clamp(size.width, Math.min(PANEL_MIN_WIDTH, maxWidth), maxWidth);
  const height = clamp(size.height, PANEL_MIN_HEIGHT, maxHeight);
  return width === size.width && height === size.height ? size : { width, height };
}

function tilesPerPage(panelWidth: number) {
  return Math.max(1, Math.floor((panelWidth - PANEL_BODY_PADDING + TILE_GAP) / (TILE_MIN_WIDTH + TILE_GAP)));
}

// De-duplicate by shape id. (Comparing the JSON of whole shapes, as before, merged two
// identical shapes drawn on purpose into one.) The JSON key is only a fallback for id-less shapes.
function shapeKey(shape: Shape) {
  return shape.id ?? JSON.stringify(shape);
}

function mergeShapes(current: Shape[], incoming: Shape[]) {
  const merged = [...current];
  const seen = new Set(current.map(shapeKey));

  incoming.forEach((shape) => {
    const key = shapeKey(shape);
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(shape);
  });

  return merged;
}

// Shapes saved before ids existed get a stable id from their database row.
function withStoredId(shape: Shape, rowId: number | undefined): Shape {
  if (shape.id || rowId === undefined) return shape;
  return { ...shape, id: `db-${rowId}` };
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

function priorityRank(
  track: TrackReferenceOrPlaceholder,
  adminIdentity: string | undefined,
  localIdentity: string
) {
  const participant = track.participant;
  const isScreenShare = track.source === Track.Source.ScreenShare;

  if (adminIdentity && participant.identity === adminIdentity) return 0;
  if (participant.identity === localIdentity) return 1;
  if (participant.isSpeaking) return 2;
  if (isScreenShare) return 3;
  return 4;
}

// ── Floating Video Strip Component ───────────────────────────────────────
function VideoStrip({ adminIdentity, perPage }: { adminIdentity?: string; perPage: number }) {
  const room = useRoomContext();
  const localIdentity = room.localParticipant.identity;

  const tracks = useTracks(
    [
      { source: Track.Source.Camera, withPlaceholder: true },
      { source: Track.Source.ScreenShare, withPlaceholder: false },
    ],
    { onlySubscribed: false }
  );

  const [page, setPage] = useState(0);

  const sortedTracks = useMemo(() => {
    return [...tracks].sort((a, b) => {
      const rankA = priorityRank(a, adminIdentity, localIdentity);
      const rankB = priorityRank(b, adminIdentity, localIdentity);
      if (rankA !== rankB) return rankA - rankB;

      const lastSpokeA = (a.participant as unknown as { lastSpokeAt?: number }).lastSpokeAt ?? 0;
      const lastSpokeB = (b.participant as unknown as { lastSpokeAt?: number }).lastSpokeAt ?? 0;
      return lastSpokeB - lastSpokeA;
    });
  }, [tracks, adminIdentity, localIdentity]);

  const pageCount = Math.max(1, Math.ceil(sortedTracks.length / perPage));

  useEffect(() => {
    setPage((current) => clamp(current, 0, pageCount - 1));
  }, [pageCount]);

  const visibleTracks = sortedTracks.slice(page * perPage, page * perPage + perPage);

  if (tracks.length === 0) {
    return <div className="video-placeholder">Waiting for others to join...</div>;
  }

  return (
    <div className="video-strip-wrap">
      {pageCount > 1 && (
        <button
          type="button"
          className="video-strip-nav"
          onClick={() => setPage((current) => clamp(current - 1, 0, pageCount - 1))}
          disabled={page === 0}
          aria-label="Previous participants"
        >
          <ChevronLeft size={14} />
        </button>
      )}

      <div className="video-strip">
        {visibleTracks.map((track) => {
          const isLocal = track.participant.identity === localIdentity;
          const name = isLocal ? 'You' : track.participant.name || 'Participant';

          return (
            <div
              className={`video-tile ${track.participant.isSpeaking ? 'speaking' : ''}`}
              key={track.participant.identity + track.source}
            >
              {'publication' in track && track.publication ? (
                <VideoTrack trackRef={track as TrackReference} />
              ) : (
                <div className="video-placeholder">Camera off</div>
              )}

              <div className="participant-overlay-badge">
                <span className="participant-name-tag" title={name}>
                  {name}
                </span>
                <div className="participant-status-icons">
                  <span
                    className={`status-chip ${track.participant.isMicrophoneEnabled ? 'on' : 'off'}`}
                    title={track.participant.isMicrophoneEnabled ? 'Mic active' : 'Muted'}
                  >
                    {track.participant.isMicrophoneEnabled ? <Mic size={11} /> : <MicOff size={11} />}
                  </span>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {pageCount > 1 && (
        <button
          type="button"
          className="video-strip-nav"
          onClick={() => setPage((current) => clamp(current + 1, 0, pageCount - 1))}
          disabled={page >= pageCount - 1}
          aria-label="Next participants"
        >
          <ChevronRight size={14} />
        </button>
      )}
    </div>
  );
}

function LiveKitMediaSync({ cameraOn, micOn }: { cameraOn: boolean; micOn: boolean }) {
  const room = useRoomContext();

  useEffect(() => {
    void room.localParticipant.setCameraEnabled(cameraOn).catch(() => {});
  }, [cameraOn, room]);

  useEffect(() => {
    void room.localParticipant.setMicrophoneEnabled(micOn).catch(() => {});
  }, [micOn, room]);

  return null;
}

// ── Main Workspace Component ─────────────────────────────────────────────
export default function ChatRoom() {
  const navigate = useNavigate();
  const location = useLocation();
  const { roomId: roomIdParam } = useParams();
  const roomId = Number(roomIdParam);
  const token = getToken();

  const navState = (location.state ?? {}) as JoinRoomNavState;
  const initialCameraOn = navState.cameraOn ?? true;
  const initialMicOn = navState.micOn ?? true;

  const socketRef = useRef<WebSocket | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const toolRef = useRef<BoardTool>('rectangle');
  const shapesRef = useRef<Shape[]>([]);
  const draftShapeRef = useRef<Shape | null>(null);
  const drawStateRef = useRef({ drawing: false, startX: 0, startY: 0 });

  const [room, setRoom] = useState<RoomInfo | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [loading, setLoading] = useState(true);
  const [selectedTool, setSelectedTool] = useState<BoardTool>('rectangle');
  const [isPanning, setIsPanning] = useState(false);
  const [shapes, setShapes] = useState<Shape[]>([]);
  const [videoToken, setVideoToken] = useState<string | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  // loading = fetching a token, connecting = joining the call, ready = in the call.
  const [videoStatus, setVideoStatus] = useState<'loading' | 'connecting' | 'ready' | 'error'>('loading');
  const [videoAttempt, setVideoAttempt] = useState(0);
  const [cameraOn, setCameraOn] = useState(initialCameraOn);
  const [micOn, setMicOn] = useState(initialMicOn);
  const [speakerOn, setSpeakerOn] = useState(true);

  // Undo/redo track only the shapes THIS user drew, so undo never removes someone else's work.
  const undoStack = useRef<Shape[]>([]);
  const redoStack = useRef<Shape[]>([]);

  // ── Floating participant panel state ───────────────────────────────────
  const [panelPosition, setPanelPosition] = useState<PanelPosition | null>(null);
  const [panelSize, setPanelSize] = useState<PanelSize>(() =>
    fitPanelSize({ width: PANEL_DEFAULT_WIDTH, height: PANEL_DEFAULT_HEIGHT })
  );
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const [isDraggingPanel, setIsDraggingPanel] = useState(false);
  const [isResizingPanel, setIsResizingPanel] = useState(false);
  const dragStateRef = useRef({ startX: 0, startY: 0, originX: 0, originY: 0 });
  const resizeStateRef = useRef({ startX: 0, startY: 0, originWidth: 0, originHeight: 0 });

  const panStateRef = useRef<{
    active: boolean;
    pointerId: number | null;
    lastX: number;
    lastY: number;
  }>({
    active: false,
    pointerId: null,
    lastX: 0,
    lastY: 0,
  });

  const cameraRef = useRef<Camera>({
    x: 0,
    y: 0,
    zoom: 1,
  });

  // Touch: one finger draws, two fingers pan and pinch-zoom.
  const touchPointsRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchRef = useRef<{
    startDistance: number;
    startMidX: number;
    startMidY: number;
    startCamera: Camera;
  } | null>(null);

  function handleSessionExpired() {
    clearToken();
    navigate('/signin', {
      replace: true,
      state: { message: 'Your session has expired. Please sign in again.' },
    });
  }

  function showToast(msg: string) {
    setToastMessage(msg);
    setTimeout(() => {
      setToastMessage((curr) => (curr === msg ? null : curr));
    }, 2800);
  }

  function clampPanelPosition(x: number, y: number, size: PanelSize): PanelPosition {
    if (typeof window === 'undefined') return { x, y };
    const maxX = Math.max(PANEL_VIEWPORT_MARGIN, window.innerWidth - size.width - PANEL_VIEWPORT_MARGIN);
    const maxY = Math.max(PANEL_VIEWPORT_MARGIN, window.innerHeight - size.height - PANEL_VIEWPORT_MARGIN);
    return {
      x: clamp(x, PANEL_VIEWPORT_MARGIN, maxX),
      y: clamp(y, PANEL_VIEWPORT_MARGIN, maxY),
    };
  }

  // Periodic token expiration check
  useEffect(() => {
    const interval = setInterval(() => {
      if (!getToken()) {
        handleSessionExpired();
      }
    }, 10000);

    return () => clearInterval(interval);
  }, []);

  // What the panel occupies on screen: just the header when collapsed.
  const visiblePanelSize: PanelSize = panelCollapsed
    ? { width: panelSize.width, height: PANEL_HEADER_HEIGHT }
    : panelSize;

  // Initial panel placement (top right; below the room pill on phones), kept on screen on resize.
  useEffect(() => {
    function placeOrClamp() {
      setPanelSize((size) => fitPanelSize(size));
      setPanelPosition((current) => {
        const base = current ?? {
          x: window.innerWidth - visiblePanelSize.width - PANEL_VIEWPORT_MARGIN,
          y: window.innerWidth <= MOBILE_BREAKPOINT ? PANEL_MOBILE_TOP : PANEL_VIEWPORT_MARGIN,
        };
        return clampPanelPosition(base.x, base.y, visiblePanelSize);
      });
    }

    placeOrClamp();
    window.addEventListener('resize', placeOrClamp);
    return () => window.removeEventListener('resize', placeOrClamp);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visiblePanelSize.width, visiblePanelSize.height]);

  // Size the canvas bitmap to its on-screen size (x devicePixelRatio). A fixed 1920x1080
  // bitmap stretched to a portrait phone turned circles into ovals.
  useEffect(() => {
    if (loading) return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    function fitCanvasToScreen() {
      const target = canvasRef.current;
      if (!target) return;
      const pixelRatio = window.devicePixelRatio || 1;
      const width = Math.max(1, Math.round(target.clientWidth * pixelRatio));
      const height = Math.max(1, Math.round(target.clientHeight * pixelRatio));
      if (target.width !== width || target.height !== height) {
        target.width = width;
        target.height = height;
      }
      cameraRef.current = clampCamera(cameraRef.current, target.clientWidth, target.clientHeight);
      redrawBoard(draftShapeRef.current);
    }

    fitCanvasToScreen();
    const observer = new ResizeObserver(fitCanvasToScreen);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [loading]);

  // Touchpad and mouse wheel, like Figma/Excalidraw:
  //   two-finger scroll / wheel -> pan the board (1:1 with the fingers)
  //   touchpad pinch / Ctrl+wheel -> zoom, gently and in proportion to the gesture
  // (Before, every scroll event zoomed by a fixed 10%, so a touchpad scroll zoomed wildly.)
  // Registered natively with passive:false so preventDefault also stops the browser's
  // own page zoom on Ctrl+wheel and pinch; React's onWheel listener is passive.
  useEffect(() => {
    if (loading) return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    function handleWheel(event: WheelEvent) {
      event.preventDefault();
      const target = canvasRef.current;
      if (!target) return;

      // deltaMode 1 = lines (some mice), 2 = pages; convert to pixels.
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? target.clientHeight : 1;
      const dx = event.deltaX * unit;
      const dy = event.deltaY * unit;

      if (event.ctrlKey || event.metaKey) {
        const rect = target.getBoundingClientRect();
        const step = clamp(dy, -WHEEL_ZOOM_MAX_STEP, WHEEL_ZOOM_MAX_STEP);
        zoomAt(event.clientX - rect.left, event.clientY - rect.top, Math.exp(-step * WHEEL_ZOOM_SPEED));
        return;
      }

      panBy(-dx * WHEEL_PAN_SPEED, -dy * WHEEL_PAN_SPEED);
    }

    canvas.addEventListener('wheel', handleWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', handleWheel);
  }, [loading]);

  const roomLabel = useMemo(() => {
    if (room?.slug) return room.slug;
    if (Number.isInteger(roomId)) return `Room ${roomId}`;
    return 'Room';
  }, [room?.slug, roomId]);

  useEffect(() => {
    toolRef.current = selectedTool;
  }, [selectedTool]);

  useEffect(() => {
    shapesRef.current = shapes;
  }, [shapes]);

  // Load room metadata + saved whiteboard history
  useEffect(() => {
    const currentToken = getToken();
    if (!currentToken) {
      handleSessionExpired();
      return;
    }
    if (!Number.isInteger(roomId)) {
      showToast('Room ID is invalid.');
      setLoading(false);
      return;
    }

    let isActive = true;

    async function loadRoomData() {
      try {
        const [roomRes, messagesRes] = await Promise.all([
          fetch(`${API_BASE}/rooms/${roomId}`, {
            headers: { Authorization: `Bearer ${currentToken}` },
          }),
          fetch(`${API_BASE}/rooms/${roomId}/messages`, {
            headers: { Authorization: `Bearer ${currentToken}` },
          }),
        ]);

        if (roomRes.status === 401 || messagesRes.status === 401) {
          handleSessionExpired();
          return;
        }

        if (!roomRes.ok) throw new Error((await roomRes.text()) || 'Unable to load room.');
        if (!messagesRes.ok) throw new Error((await messagesRes.text()) || 'Unable to load room history.');

        const roomPayload = (await roomRes.json()) as RoomInfo;
        const messagesPayload = (await messagesRes.json()) as StoredMessage[];
        const parsedShapes = messagesPayload
          .map((entry) => {
            const shape = parseShape(entry.message);
            return shape ? withStoredId(shape, entry.id) : null;
          })
          .filter((shape): shape is Shape => shape !== null);

        if (!isActive) return;

        const mergedShapes = mergeShapes(shapesRef.current, parsedShapes);
        setRoom(roomPayload);
        setShapes(mergedShapes);
        shapesRef.current = mergedShapes;
      } catch (error) {
        if (!isActive) return;
        showToast(error instanceof Error ? error.message : 'Unable to load this board.');
      } finally {
        if (isActive) setLoading(false);
      }
    }

    void loadRoomData();
    return () => {
      isActive = false;
    };
  }, [navigate, roomId, token]);

  // Fetch LiveKit video token
  useEffect(() => {
    const currentToken = getToken();
    if (!currentToken || !Number.isInteger(roomId)) return;

    let isActive = true;
    setVideoStatus('loading');

    async function fetchVideoToken() {
      try {
        const res = await fetch(`${API_BASE}/video-token`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${currentToken}`,
          },
          body: JSON.stringify({ roomId }),
        });

        if (res.status === 401) {
          handleSessionExpired();
          return;
        }

        const text = await res.text();
        if (!res.ok) throw new Error(text || 'Unable to start video calling.');

        const data = JSON.parse(text) as { token?: string; url?: string };
        if (!data.token || !data.url) throw new Error('LiveKit token response was incomplete.');

        if (!isActive) return;
        setVideoToken(data.token);
        setVideoUrl(data.url);
        setVideoStatus('connecting'); // "ready" only once LiveKit reports it has connected
      } catch (error) {
        if (!isActive) return;
        setVideoToken(null);
        setVideoUrl(null);
        setVideoStatus('error');
        showToast(error instanceof Error ? error.message : 'Unable to start video calling.');
      }
    }

    void fetchVideoToken();
    return () => {
      isActive = false;
    };
  }, [roomId, token, videoAttempt]);

  // Whiteboard realtime sync over WebSocket
  useEffect(() => {
    const currentToken = getToken();
    if (!currentToken || !Number.isInteger(roomId)) return;

    const socket = new WebSocket(`${WS_BASE}?token=${encodeURIComponent(currentToken)}`);
    socketRef.current = socket;
    // Set when we close the socket ourselves (leaving the room), so that is not reported
    // to the user as a lost connection.
    let closedByUs = false;

    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({ type: 'join_room', roomId }));
    });

    socket.addEventListener('message', (event) => {
      try {
        const data = JSON.parse(event.data) as SocketMessage;
        if (data.roomId !== roomId) return;

        // Someone undid one of their shapes.
        if (data.type === 'shape_deleted' && data.shapeId) {
          const nextShapes = shapesRef.current.filter((shape) => shape.id !== data.shapeId);
          shapesRef.current = nextShapes;
          setShapes(nextShapes);
          return;
        }

        if (data.type !== 'chat' || !data.message) return;

        const parsed = parseShape(data.message);
        if (!parsed) return;
        const incomingShape = withStoredId(parsed, data.id);

        // One of our shapes that we have undone since sending it: the server's save can
        // finish after the undo, and its echo must not bring the shape back.
        if (incomingShape.id && redoStack.current.some((shape) => shape.id === incomingShape.id)) return;

        // Our own shapes come back as an echo; the id de-duplication in mergeShapes drops them.
        const nextShapes = mergeShapes(shapesRef.current, [incomingShape]);
        shapesRef.current = nextShapes;
        setShapes(nextShapes);
      } catch {
        // ignore malformed payloads
      }
    });

    socket.addEventListener('close', (event) => {
      if (closedByUs) return;
      if (event.code === 1008 || event.reason === 'Unauthorized') {
        handleSessionExpired();
        return;
      }
      showToast('Connection interrupted. Reconnecting if sync stops.');
    });

    return () => {
      closedByUs = true;
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'leave_room', roomId }));
      }
      socket.close();
      socketRef.current = null;
    };
  }, [roomId, token]);

  // Canvas redraw trigger on shapes change
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const context = canvas.getContext('2d');
    if (!context) return;

    drawScene(canvas, context, shapes, cameraRef.current, draftShapeRef.current);
  }, [shapes]);

  function getCanvasCoordinates(event: ReactPointerEvent<HTMLCanvasElement>) {
    const canvas = canvasRef.current;
    if (!canvas) return null;

    // Camera and shapes live in CSS pixels, so no bitmap scaling is needed here.
    const rect = canvas.getBoundingClientRect();
    const screenX = event.clientX - rect.left;
    const screenY = event.clientY - rect.top;
    const camera = cameraRef.current;

    // Clamped so a stroke dragged past the window edge stays on the board
    // (the server rejects shapes outside it).
    return {
      x: clampToBoard((screenX - camera.x) / camera.zoom),
      y: clampToBoard((screenY - camera.y) / camera.zoom),
    };
  }

  // Every camera change goes through here: keeps the view inside the board, then redraws.
  function applyCamera(next: { x: number; y: number; zoom: number }) {
    const canvas = canvasRef.current;
    cameraRef.current = canvas ? clampCamera(next, canvas.clientWidth, canvas.clientHeight) : next;
    redrawBoard();
  }

  // Send a message to the room; false when the connection is down.
  function sendToRoom(payload: Record<string, unknown>) {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify({ roomId, ...payload }));
    return true;
  }

  // Zoom by `factor`, keeping the board point under (screenX, screenY) where it is.
  function zoomAt(screenX: number, screenY: number, factor: number) {
    const camera = cameraRef.current;
    const newZoom = clamp(camera.zoom * factor, MIN_ZOOM, MAX_ZOOM);
    if (newZoom === camera.zoom) return;

    const worldX = (screenX - camera.x) / camera.zoom;
    const worldY = (screenY - camera.y) / camera.zoom;
    applyCamera({
      zoom: newZoom,
      x: screenX - worldX * newZoom,
      y: screenY - worldY * newZoom,
    });
  }

  function panBy(dx: number, dy: number) {
    const camera = cameraRef.current;
    applyCamera({ ...camera, x: camera.x + dx, y: camera.y + dy });
  }

  // Two fingers down: cancel any stroke the first finger started and begin pan/zoom.
  function startPinch(canvas: HTMLCanvasElement) {
    const [a, b] = [...touchPointsRef.current.values()];
    const rect = canvas.getBoundingClientRect();
    drawStateRef.current.drawing = false;
    draftShapeRef.current = null;
    // A one-finger hand-tool pan becomes a pinch; it must not resume with a jump afterwards.
    panStateRef.current = { active: false, pointerId: null, lastX: 0, lastY: 0 };
    setIsPanning(false);
    pinchRef.current = {
      startDistance: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)),
      startMidX: (a.x + b.x) / 2 - rect.left,
      startMidY: (a.y + b.y) / 2 - rect.top,
      startCamera: { ...cameraRef.current },
    };
    redrawBoard(null);
  }

  // Zoom by the change in finger distance; keep the point under the fingers' midpoint fixed.
  function updatePinch(canvas: HTMLCanvasElement) {
    const pinch = pinchRef.current;
    if (!pinch) return;
    const [a, b] = [...touchPointsRef.current.values()];
    const rect = canvas.getBoundingClientRect();
    const midX = (a.x + b.x) / 2 - rect.left;
    const midY = (a.y + b.y) / 2 - rect.top;
    const { startCamera } = pinch;
    const zoom = clamp(
      startCamera.zoom * (Math.hypot(b.x - a.x, b.y - a.y) / pinch.startDistance),
      MIN_ZOOM,
      MAX_ZOOM
    );
    const worldX = (pinch.startMidX - startCamera.x) / startCamera.zoom;
    const worldY = (pinch.startMidY - startCamera.y) / startCamera.zoom;
    applyCamera({ zoom, x: midX - worldX * zoom, y: midY - worldY * zoom });
  }

  // Forget a lifted finger. True when the event belonged to a pinch (it must not draw).
  function releaseTouch(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (event.pointerType !== 'touch') return false;
    touchPointsRef.current.delete(event.pointerId);
    if (!pinchRef.current) return false;
    if (touchPointsRef.current.size < 2) pinchRef.current = null;
    return true;
  }

  function redrawBoard(previewShape?: Shape | null) {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const context = canvas.getContext('2d');
    if (!context) return;

    drawScene(canvas, context, shapesRef.current, cameraRef.current, previewShape);
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (event.pointerType === 'touch') {
      touchPointsRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      event.currentTarget.setPointerCapture(event.pointerId);
      if (touchPointsRef.current.size === 2) {
        startPinch(event.currentTarget);
        return;
      }
      if (touchPointsRef.current.size > 2 || pinchRef.current) return;
    }

    // PAN: hand tool (left click / one finger), or right / middle click with any tool.
    if (event.button === 2 || event.button === 1 || (event.button === 0 && toolRef.current === 'hand')) {
      event.preventDefault();
      panStateRef.current = {
        active: true,
        pointerId: event.pointerId,
        lastX: event.clientX,
        lastY: event.clientY,
      };
      setIsPanning(true);
      event.currentTarget.setPointerCapture(event.pointerId);
      return;
    }

    // ONLY LEFT CLICK DRAWS
    if (event.button !== 0) return;

    const coordinates = getCanvasCoordinates(event);
    if (!coordinates) return;

    drawStateRef.current = {
      drawing: true,
      startX: coordinates.x,
      startY: coordinates.y,
    };

    event.currentTarget.setPointerCapture(event.pointerId);

    if (toolRef.current === 'pencil') {
      draftShapeRef.current = {
        type: 'pencil',
        points: [coordinates],
      };
      redrawBoard(draftShapeRef.current);
    }
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (event.pointerType === 'touch' && touchPointsRef.current.has(event.pointerId)) {
      touchPointsRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pinchRef.current) {
        updatePinch(event.currentTarget);
        return;
      }
    }

    // PANNING
    if (panStateRef.current.active && panStateRef.current.pointerId === event.pointerId) {
      const dx = event.clientX - panStateRef.current.lastX;
      const dy = event.clientY - panStateRef.current.lastY;
      panStateRef.current.lastX = event.clientX;
      panStateRef.current.lastY = event.clientY;
      panBy(dx, dy);
      return;
    }

    // DRAWING
    if (!drawStateRef.current.drawing) return;

    const coordinates = getCanvasCoordinates(event);
    if (!coordinates) return;

    if (toolRef.current === 'pencil') {
      const draft = draftShapeRef.current;
      if (!draft || draft.type !== 'pencil') return;

      // Skip points closer than 2 screen pixels to the last one (invisible difference,
      // much smaller strokes) and stop at the server's per-stroke limit.
      const last = draft.points[draft.points.length - 1];
      const minGap = 2 / cameraRef.current.zoom;
      if (last && Math.hypot(coordinates.x - last.x, coordinates.y - last.y) < minGap) return;
      if (draft.points.length >= MAX_PENCIL_POINTS) return;

      draft.points.push(coordinates);
      redrawBoard(draft);
      return;
    }

    const tool = toolRef.current;
    if (tool === 'hand') return;

    draftShapeRef.current = buildShape(
      tool,
      drawStateRef.current.startX,
      drawStateRef.current.startY,
      coordinates.x,
      coordinates.y
    );

    redrawBoard(draftShapeRef.current);
  }

  function finishDrawing(event: ReactPointerEvent<HTMLCanvasElement>, shouldCommit: boolean) {
    if (!drawStateRef.current.drawing) return;
    const coordinates = getCanvasCoordinates(event);
    drawStateRef.current.drawing = false;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }

    if (!coordinates || !shouldCommit) {
      draftShapeRef.current = null;
      redrawBoard(null);
      return;
    }

    let nextShape: Shape;
    const tool = toolRef.current;

    if (tool === 'hand') {
      draftShapeRef.current = null;
      return;
    } else if (tool === 'pencil') {
      if (!draftShapeRef.current || draftShapeRef.current.type !== 'pencil') return;
      nextShape = draftShapeRef.current;
    } else {
      nextShape = buildShape(
        tool,
        drawStateRef.current.startX,
        drawStateRef.current.startY,
        coordinates.x,
        coordinates.y
      );
    }

    // A fresh id for every shape, pencil strokes included (they could not be undone before).
    nextShape = { ...nextShape, id: crypto.randomUUID() };

    draftShapeRef.current = null;
    addShapeLocally(nextShape);
    undoStack.current.push(nextShape);
    redoStack.current = [];
    sendToRoom({ type: 'chat', message: JSON.stringify(nextShape) });
  }

  function addShapeLocally(shape: Shape) {
    const nextShapes = mergeShapes(shapesRef.current, [shape]);
    shapesRef.current = nextShapes;
    setShapes(nextShapes);
  }

  function removeShapeLocally(shapeId: string) {
    const nextShapes = shapesRef.current.filter((shape) => shape.id !== shapeId);
    shapesRef.current = nextShapes;
    setShapes(nextShapes);
  }

  // End a pan if this pointer was panning. True when it was.
  function endPan(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (!panStateRef.current.active || panStateRef.current.pointerId !== event.pointerId) return false;
    panStateRef.current.active = false;
    panStateRef.current.pointerId = null;
    setIsPanning(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    return true;
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (releaseTouch(event)) return;
    if (endPan(event)) return;

    if (event.button === 0) {
      finishDrawing(event, true);
    }
  }

  function handlePointerLeave(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (panStateRef.current.active) return;
    if (event.button === 0) {
      finishDrawing(event, false);
    }
  }

  // The browser took the pointer away (e.g. a system gesture): drop the stroke, draw nothing.
  function handlePointerCancel(event: ReactPointerEvent<HTMLCanvasElement>) {
    releaseTouch(event);
    endPan(event);
    finishDrawing(event, false);
  }

  function handleLeaveRoom() {
    navigate('/join-room', { replace: true });
  }

  // Undo removes your last shape for everyone (server deletes it and broadcasts).
  function undo() {
    const shape = undoStack.current[undoStack.current.length - 1];
    if (!shape?.id) return;

    if (!sendToRoom({ type: 'delete_shape', shapeId: shape.id })) {
      showToast('Offline: reconnect to undo.');
      return;
    }

    undoStack.current.pop();
    redoStack.current.push(shape);
    removeShapeLocally(shape.id);
    redrawBoard();
  }

  // Redo puts the same shape (same id) back for everyone.
  function redo() {
    const shape = redoStack.current[redoStack.current.length - 1];
    if (!shape) return;

    if (!sendToRoom({ type: 'chat', message: JSON.stringify(shape) })) {
      showToast('Offline: reconnect to redo.');
      return;
    }

    redoStack.current.pop();
    undoStack.current.push(shape);
    addShapeLocally(shape);
    redrawBoard();
  }

  // Keyboard Shortcuts
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key.toLowerCase() === 'h' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        setSelectedTool('hand');
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z' && !event.shiftKey) {
        event.preventDefault();
        undo();
      }
      if (
        (event.ctrlKey || event.metaKey) &&
        (event.key.toLowerCase() === 'y' || (event.shiftKey && event.key.toLowerCase() === 'z'))
      ) {
        event.preventDefault();
        redo();
      }
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Panel Drag handlers
  function handlePanelDragPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (!panelPosition) return;
    dragStateRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      originX: panelPosition.x,
      originY: panelPosition.y,
    };
    setIsDraggingPanel(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function handlePanelDragPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!isDraggingPanel) return;
    const deltaX = event.clientX - dragStateRef.current.startX;
    const deltaY = event.clientY - dragStateRef.current.startY;
    const next = clampPanelPosition(
      dragStateRef.current.originX + deltaX,
      dragStateRef.current.originY + deltaY,
      visiblePanelSize
    );
    setPanelPosition(next);
  }

  function handlePanelDragPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    if (!isDraggingPanel) return;
    setIsDraggingPanel(false);
    event.currentTarget.releasePointerCapture(event.pointerId);
  }

  // Panel Resize handlers
  function handlePanelResizePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    event.stopPropagation();
    resizeStateRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      originWidth: panelSize.width,
      originHeight: panelSize.height,
    };
    setIsResizingPanel(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function handlePanelResizePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!isResizingPanel) return;
    const deltaX = event.clientX - resizeStateRef.current.startX;
    const deltaY = event.clientY - resizeStateRef.current.startY;
    const nextSize = fitPanelSize({
      width: resizeStateRef.current.originWidth + deltaX,
      height: resizeStateRef.current.originHeight + deltaY,
    });
    setPanelSize(nextSize);
    setPanelPosition((current) => (current ? clampPanelPosition(current.x, current.y, nextSize) : current));
  }

  function handlePanelResizePointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    if (!isResizingPanel) return;
    setIsResizingPanel(false);
    event.currentTarget.releasePointerCapture(event.pointerId);
  }

  function handleCopyRoomId() {
    if (roomId) {
      void navigator.clipboard.writeText(String(roomId));
      setCopied(true);
      showToast(`Copied Room ID #${roomId} to clipboard`);
      setTimeout(() => setCopied(false), 2000);
    }
  }

  return (
    <main className="board-shell">
      <section className="board-panel">
        {/* Canvas as Hero */}
        {loading ? (
          <div className="board-empty">Connecting to workspace...</div>
        ) : (
          <div className="canvas-wrap">
            <canvas
              ref={canvasRef}
              className={`board-canvas ${selectedTool === 'hand' ? 'tool-hand' : ''} ${
                isPanning ? 'panning' : ''
              }`}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerCancel}
              onPointerLeave={handlePointerLeave}
              onContextMenu={(event) => event.preventDefault()}
            />
          </div>
        )}

        {/* Top-Left Room Metadata Badge */}
        <div className="room-meta-pill">
          <span className="room-meta-name">{roomLabel}</span>
          <span className="room-meta-divider" />
          <span className="room-id-badge">#{roomId}</span>
          <button
            className="copy-id-btn"
            type="button"
            onClick={handleCopyRoomId}
            title="Copy Room ID"
            aria-label="Copy Room ID"
          >
            {copied ? <Check size={13} color="var(--success)" /> : <Copy size={13} />}
          </button>
        </div>

        {/* Status Toast */}
        {toastMessage && <div className="status-toast">{toastMessage}</div>}

        {/* Floating Participant Video Panel (PiP) */}
        {panelPosition && (
          <div
            className={`video-wrap ${isDraggingPanel || isResizingPanel ? 'no-transition' : ''} ${
              isDraggingPanel ? 'dragging' : ''
            } ${panelCollapsed ? 'collapsed' : ''}`}
            style={{
              left: panelPosition.x,
              top: panelPosition.y,
              width: visiblePanelSize.width,
              height: visiblePanelSize.height,
            }}
          >
            <div
              className="panel-drag-handle"
              onPointerDown={handlePanelDragPointerDown}
              onPointerMove={handlePanelDragPointerMove}
              onPointerUp={handlePanelDragPointerUp}
              onPointerCancel={handlePanelDragPointerUp}
              onPointerLeave={handlePanelDragPointerUp}
              aria-label="Drag participant panel"
            >
              <div className="panel-drag-title">
                <Users size={12} />
                <span>Participants</span>
              </div>
              <div className="panel-header-actions">
                <span className="panel-participant-count">Live</span>
                <button
                  type="button"
                  className="panel-collapse-btn"
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={() => setPanelCollapsed((current) => !current)}
                  aria-label={panelCollapsed ? 'Show videos' : 'Hide videos'}
                  aria-expanded={!panelCollapsed}
                  title={panelCollapsed ? 'Show videos' : 'Hide videos'}
                >
                  {panelCollapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
                </button>
              </div>
            </div>

            {/* Hidden (not unmounted) when collapsed, so the call and audio keep running. */}
            <div className="video-wrap-body">
              {(videoStatus === 'loading' || videoStatus === 'connecting') && (
                <div className="video-placeholder video-status">Connecting video...</div>
              )}
              {videoStatus === 'error' && (
                <div className="video-placeholder video-status error">
                  <span>Video unavailable</span>
                  <button
                    type="button"
                    className="video-retry-btn"
                    onClick={() => setVideoAttempt((attempt) => attempt + 1)}
                  >
                    Retry
                  </button>
                </div>
              )}
              {videoToken && videoUrl && (
                <LiveKitRoom
                  key={videoAttempt}
                  token={videoToken}
                  serverUrl={videoUrl}
                  connect={true}
                  video={cameraOn}
                  audio={micOn}
                  onError={() => setVideoStatus('error')}
                  onConnected={() => setVideoStatus('ready')}
                  onDisconnected={() => setVideoStatus('error')}
                >
                  <RoomAudioRenderer muted={!speakerOn} />
                  <LiveKitMediaSync cameraOn={cameraOn} micOn={micOn} />
                  <VideoStrip adminIdentity={room?.admin?.id} perPage={tilesPerPage(panelSize.width)} />
                </LiveKitRoom>
              )}
            </div>

            <div
              className="panel-resize-grip-corner"
              onPointerDown={handlePanelResizePointerDown}
              onPointerMove={handlePanelResizePointerMove}
              onPointerUp={handlePanelResizePointerUp}
              onPointerLeave={handlePanelResizePointerUp}
              role="separator"
              aria-label="Resize panel"
            >
              <span aria-hidden="true" />
            </div>
          </div>
        )}

        {/* Ergonomic Floating Bottom Dock Toolbar */}
        <nav className="dock-toolbar" aria-label="Meeting Controls">
          {/* Drawing Tools Cluster */}
          <div className="dock-group" role="group" aria-label="Drawing Tools">
            <button
              className={`dock-item ${selectedTool === 'hand' ? 'active' : ''}`}
              type="button"
              onClick={() => setSelectedTool('hand')}
              title="Hand: drag to move the board (H)"
              aria-label="Hand"
            >
              <Hand size={17} />
            </button>
            <button
              className={`dock-item ${selectedTool === 'rectangle' ? 'active' : ''}`}
              type="button"
              onClick={() => setSelectedTool('rectangle')}
              title="Rectangle tool"
              aria-label="Rectangle"
            >
              <Square size={17} />
            </button>
            <button
              className={`dock-item ${selectedTool === 'circle' ? 'active' : ''}`}
              type="button"
              onClick={() => setSelectedTool('circle')}
              title="Circle tool"
              aria-label="Circle"
            >
              <Circle size={17} />
            </button>
            <button
              className={`dock-item ${selectedTool === 'line' ? 'active' : ''}`}
              type="button"
              onClick={() => setSelectedTool('line')}
              title="Line tool"
              aria-label="Line"
            >
              <Slash size={17} />
            </button>
            <button
              className={`dock-item ${selectedTool === 'pencil' ? 'active' : ''}`}
              type="button"
              onClick={() => setSelectedTool('pencil')}
              title="Freehand Pencil"
              aria-label="Pencil"
            >
              <Pencil size={17} />
            </button>
          </div>

          <div className="dock-separator" />

          {/* History Cluster */}
          <div className="dock-group" role="group" aria-label="History">
            <button
              className="dock-item"
              type="button"
              onClick={undo}
              title="Undo (Ctrl+Z)"
              aria-label="Undo"
            >
              <Undo2 size={17} />
            </button>
            <button
              className="dock-item"
              type="button"
              onClick={redo}
              title="Redo (Ctrl+Y)"
              aria-label="Redo"
            >
              <Redo2 size={17} />
            </button>
          </div>

          <div className="dock-separator" />

          {/* Media Cluster */}
          <div className="dock-group" role="group" aria-label="Media Controls">
            <button
              className={`dock-item ${!cameraOn ? 'muted' : ''}`}
              type="button"
              onClick={() => setCameraOn((prev) => !prev)}
              title={cameraOn ? 'Turn off camera' : 'Turn on camera'}
              aria-label="Camera"
            >
              {cameraOn ? <Video size={17} /> : <VideoOff size={17} />}
            </button>
            <button
              className={`dock-item ${!micOn ? 'muted' : ''}`}
              type="button"
              onClick={() => setMicOn((prev) => !prev)}
              title={micOn ? 'Mute microphone' : 'Unmute microphone'}
              aria-label="Microphone"
            >
              {micOn ? <Mic size={17} /> : <MicOff size={17} />}
            </button>
            <button
              className={`dock-item ${!speakerOn ? 'muted' : ''}`}
              type="button"
              onClick={() => setSpeakerOn((prev) => !prev)}
              title={speakerOn ? 'Mute audio' : 'Unmute audio'}
              aria-label="Audio"
            >
              {speakerOn ? <Volume2 size={17} /> : <VolumeX size={17} />}
            </button>
          </div>

          <div className="dock-separator" />

          {/* Room Action */}
          <div className="dock-group">
            <button
              className="dock-leave-btn"
              type="button"
              onClick={handleLeaveRoom}
              title="Leave Room"
            >
              <LogOut size={15} />
              <span>Leave</span>
            </button>
          </div>
        </nav>
      </section>
    </main>
  );
}