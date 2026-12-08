import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { AsciiCube } from './AsciiCube';
import { FACES, INITIAL_CUBE, randomTurn, sameVector, turnCube, type CubeTurn } from './cube-state';
import './status-cube.css';

const ROTATION_AXES = ['1, 0, 0', '0, 1, 0', '0, 0, 1'];
const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

function subscribeToMotion(onChange: () => void) {
  const media = window.matchMedia(REDUCED_MOTION);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

function prefersReducedMotion() {
  return window.matchMedia(REDUCED_MOTION).matches;
}

function subscribeToVisibility(onChange: () => void) {
  document.addEventListener('visibilitychange', onChange);
  return () => document.removeEventListener('visibilitychange', onChange);
}

function isTabVisible() {
  return !document.hidden;
}

export function StatusCube({ label, visible }: { label: string; visible: boolean }) {
  const reducedMotion = useSyncExternalStore(subscribeToMotion, prefersReducedMotion);
  const tabVisible = useSyncExternalStore(subscribeToVisibility, isTabVisible);
  const paused = !visible || !tabVisible;
  return (
    <div className="avatar-wrap status-cube-stage" role="img" aria-label={label}>
      {reducedMotion ? <AsciiCube paused={paused} /> : <AnimatedCube paused={paused} />}
    </div>
  );
}

function AnimatedCube({ paused }: { paused: boolean }) {
  const [cube, setCube] = useState(INITIAL_CUBE);
  const [turn, setTurn] = useState<CubeTurn | null>(null);
  const [direction] = useState(() => Math.random() < 0.5 ? 'normal' : 'reverse');
  const previousTurn = useRef<CubeTurn>(undefined);

  useEffect(() => {
    if (paused || turn) return;
    const timer = setTimeout(() => {
      setTurn(randomTurn(previousTurn.current));
    }, 600 + Math.random() * 350);
    return () => clearTimeout(timer);
  }, [paused, turn]);

  function finishTurn() {
    if (!turn) return;
    previousTurn.current = turn;
    setCube(current => turnCube(current, turn));
    setTurn(null);
  }

  const stillPieces = [];
  const movingPieces = [];
  for (const piece of cube) {
    const [x, y, z] = piece.position;
    const element = (
      <div
        className="status-cube-piece"
        key={piece.id}
        style={{ '--cube-x': x, '--cube-y': y, '--cube-z': z } as CSSProperties}
      >
        {FACES.map(face => {
          const color = piece.stickers.find(sticker => sameVector(sticker.normal, face.normal))?.color;
          return <div className={`status-cube-face status-cube-face-${face.name}`} key={face.name} data-sticker={color} />;
        })}
      </div>
    );
    if (turn && piece.position[turn.axis] === turn.layer) movingPieces.push(element);
    else stillPieces.push(element);
  }

  return (
    <div className="status-cube-view" data-paused={paused || undefined} aria-hidden="true">
      <div className="status-cube-model" style={{ animationDirection: direction }}>
        {stillPieces}
        {turn && (
          <div
            className="status-cube-turn"
            style={{ '--cube-axis': ROTATION_AXES[turn.axis], '--cube-angle': `${turn.direction * 90}deg` } as CSSProperties}
            onAnimationEnd={finishTurn}
          >
            {movingPieces}
          </div>
        )}
      </div>
    </div>
  );
}
