export type Tool = 'rectangle' | 'circle' | 'line'| 'pencil';

type Camera = {
    x: number;
    y: number;
    zoom: number;
};

export const MIN_ZOOM = 0.15;
export const MAX_ZOOM = 4;

// The board is a fixed area centred on (0, 0): from BOARD_MIN to BOARD_MAX on both axes
// (100,000 x 100,000 px). Big enough to feel endless, small enough that nobody gets lost.
// Keep in sync with BOARD_MIN/BOARD_MAX in apps/ws-backend, which rejects shapes outside it.
export const BOARD_MIN = -50_000;
export const BOARD_MAX = 50_000;
// Most points one pencil stroke may have (the server refuses longer strokes).
export const MAX_PENCIL_POINTS = 5_000;

export function clampToBoard(value: number) {
  return Math.min(BOARD_MAX, Math.max(BOARD_MIN, value));
}

// Keep the view inside the board. `offset` is camera.x (or .y): the screen position of board 0.
function clampAxis(offset: number, viewSize: number, zoom: number) {
  const boardSize = (BOARD_MAX - BOARD_MIN) * zoom;
  if (boardSize <= viewSize) {
    // Whole board fits on screen: centre it.
    return viewSize / 2 - ((BOARD_MIN + BOARD_MAX) / 2) * zoom;
  }
  const maxOffset = -BOARD_MIN * zoom;          // left/top edge of the screen at BOARD_MIN
  const minOffset = viewSize - BOARD_MAX * zoom; // right/bottom edge of the screen at BOARD_MAX
  return Math.min(maxOffset, Math.max(minOffset, offset));
}

// Limit the zoom level and keep the visible area inside the board.
export function clampCamera(camera: Camera, viewWidth: number, viewHeight: number): Camera {
  const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, camera.zoom));
  return {
    zoom,
    x: clampAxis(camera.x, viewWidth, zoom),
    y: clampAxis(camera.y, viewHeight, zoom),
  };
}

// Dot grid that moves and scales with the camera, so panning and zooming are visible
// on an otherwise empty infinite board.
const GRID_SPACING = 32;

function drawGrid(context: CanvasRenderingContext2D, width: number, height: number, camera: Camera) {
  let spacing = GRID_SPACING * camera.zoom;
  while (spacing < 14) spacing *= 2; // zoomed far out: skip dots instead of drawing thousands
  const offsetX = ((camera.x % spacing) + spacing) % spacing;
  const offsetY = ((camera.y % spacing) + spacing) % spacing;
  const dot = Math.max(1, Math.min(2, camera.zoom * 1.5));

  context.fillStyle = 'rgba(148, 163, 184, 0.16)';
  for (let x = offsetX; x < width; x += spacing) {
    for (let y = offsetY; y < height; y += spacing) {
      context.fillRect(x - dot / 2, y - dot / 2, dot, dot);
    }
  }
}


// Every shape carries a unique id (crypto.randomUUID) so it can be de-duplicated,
// undone and deleted across all clients. Shapes saved before ids existed get one on load.
export type Shape = (
  | {
      type: 'rectangle';
      x: number;
      y: number;
      width: number;
      height: number;
    }
  | {
      type: 'circle';
      centerX: number;
      centerY: number;
      radius: number;
    }
  | {
      type: 'line';
      startX: number;
      startY: number;
      endX: number;
      endY: number;
    }
    |{
      type: 'pencil';
      points: {
        x :number;
        y :number;
      }[]
    }
) & { id?: string };

    function transformPoint(
    x: number,
    y: number,
    camera: Camera
) {
    return {
        x: x * camera.zoom + camera.x,
        y: y * camera.zoom + camera.y,
    };
}

export function parseShape(message: string): Shape | null {
  try {
    const parsed = JSON.parse(message) as Partial<Shape> & { type?: string };
    const id = typeof parsed.id === 'string' ? parsed.id : undefined;

    if (parsed.type === 'rectangle') {
      return {
        id,
        type: 'rectangle',
        x: Number(parsed.x),
        y: Number(parsed.y),
        width: Number(parsed.width),
        height: Number(parsed.height),
      };
    }

    if (parsed.type === 'circle') {
      return {
        id,
        type: 'circle',
        centerX: Number(parsed.centerX),
        centerY: Number(parsed.centerY),
        radius: Number(parsed.radius),
      };
    }

    if (parsed.type === 'line') {
      return {
        id,
        type: 'line',
        startX: Number(parsed.startX),
        startY: Number(parsed.startY),
        endX: Number(parsed.endX),
        endY: Number(parsed.endY),
      };
    }

    if (parsed.type === 'pencil') {
    return {
        id,
        type: 'pencil',
        points: Array.isArray(parsed.points)
            ? parsed.points.map((point) => ({
                  x: Number((point as any).x),
                  y: Number((point as any).y),
              }))
            : [],
    };
}

    return null;
  } catch {
    return null;
  }
}

export function drawScene(
  canvas: HTMLCanvasElement,
  context: CanvasRenderingContext2D,
  shapes: Shape[],
  camera: Camera,
  previewShape?: Shape | null
) {
  // The canvas bitmap is (CSS size x devicePixelRatio). The background is painted in
  // bitmap pixels; shapes are drawn in CSS pixels so they keep their true proportions
  // on any screen shape and stay sharp on high-density phone screens.
  const pixelRatio = canvas.clientWidth > 0 ? canvas.width / canvas.clientWidth : 1;
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, canvas.width, canvas.height);
  const boardGradient = context.createLinearGradient(0, 0, 0, canvas.height);
  boardGradient.addColorStop(0, '#03050a');
  boardGradient.addColorStop(0.24, '#020408');
  boardGradient.addColorStop(0.62, '#010307');
  boardGradient.addColorStop(1, '#000102');
  context.fillStyle = boardGradient;
  context.fillRect(0, 0, canvas.width, canvas.height);

  const glassGlow = context.createRadialGradient(
    canvas.width * 0.28,
    canvas.height * 0.18,
    0,
    canvas.width * 0.28,
    canvas.height * 0.18,
    canvas.width * 0.95
  );
  glassGlow.addColorStop(0, 'rgba(28, 54, 96, 0.08)');
  glassGlow.addColorStop(0.35, 'rgba(10, 28, 58, 0.05)');
  glassGlow.addColorStop(1, 'rgba(0, 0, 0, 0)');
  context.fillStyle = glassGlow;
  context.fillRect(0, 0, canvas.width, canvas.height);

  const sheen = context.createLinearGradient(0, 0, canvas.width, canvas.height);
  sheen.addColorStop(0, 'rgba(54, 84, 140, 0.035)');
  sheen.addColorStop(0.12, 'rgba(54, 84, 140, 0.01)');
  sheen.addColorStop(0.48, 'rgba(0, 0, 0, 0)');
  sheen.addColorStop(1, 'rgba(8, 12, 18, 0.06)');
  context.fillStyle = sheen;
  context.fillRect(0, 0, canvas.width, canvas.height);

  context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  drawGrid(context, canvas.clientWidth, canvas.clientHeight, camera);
  shapes.forEach((shape) =>
    drawShape(context, shape, camera, false)
);

if (previewShape) {
    drawShape(context, previewShape, camera, true);
}
}

function drawShape(
  context: CanvasRenderingContext2D,
    shape: Shape,
    camera: Camera,
    isPreview: boolean
) {
  context.strokeStyle = isPreview ? 'rgba(78, 96, 128, 0.52)' : '#bfc9d6';
  context.fillStyle = 'rgba(34, 46, 62, 0.18)';
  context.lineWidth = 2;

  if (shape.type === 'pencil') {

    if (shape.points.length < 2) {
        return;
    }

    context.beginPath();

    const first = transformPoint(
    shape.points[0].x,
    shape.points[0].y,
    camera
  
);

context.moveTo(first.x, first.y);

for (let i = 1; i < shape.points.length; i++) {

    const point = transformPoint(
        shape.points[i].x,
        shape.points[i].y,
        camera
    );

    context.lineTo(
        point.x,
        point.y
    );
}


    context.stroke();
    context.closePath();

    return;
}

  if (shape.type === 'rectangle') {

    const topLeft = transformPoint(
        shape.x,
        shape.y,
        camera
    );

    context.strokeRect(
        topLeft.x,
        topLeft.y,
        shape.width * camera.zoom,
        shape.height * camera.zoom
    );

    if (!isPreview) {
        context.fillRect(
            topLeft.x,
            topLeft.y,
            shape.width * camera.zoom,
            shape.height * camera.zoom
        );
    }

    return;
}

  if (shape.type === 'circle') {

    const center = transformPoint(
        shape.centerX,
        shape.centerY,
        camera
    );

    context.beginPath();

    context.arc(
        center.x,
        center.y,
        shape.radius * camera.zoom,
        0,
        Math.PI * 2
    );

    if (!isPreview) {
        context.fill();
    }

    context.stroke();
    context.closePath();

    return;
}

  const start = transformPoint(
    shape.startX,
    shape.startY,
    camera
);

const end = transformPoint(
    shape.endX,
    shape.endY,
    camera
);

context.beginPath();

context.moveTo(
    start.x,
    start.y
);

context.lineTo(
    end.x,
    end.y
);

context.stroke();
context.closePath();
}
export function buildShape(
  tool: Tool,
  startX: number,
  startY: number,
  endX: number,
  endY: number
): Shape {
  const width = endX - startX;
  const height = endY - startY;

  if (tool === 'rectangle') {
    return {
      type: 'rectangle',
      x: startX,
      y: startY,
      width,
      height,
    };
  }

  if (tool === 'circle') {
    return {
      type: 'circle',
      centerX: startX + width / 2,
      centerY: startY + height / 2,
      radius: Math.sqrt(width * width + height * height) / 2,
    };
  }

  return {
    type: 'line',
    startX,
    startY,
    endX,
    endY,
  };
}
