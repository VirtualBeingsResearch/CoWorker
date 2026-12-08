import { useEffect, useState, type PointerEvent } from 'react';
import { t } from '../i18n/admin';
import type { ActivityState } from '../lib/runtimeFeed';
import './lifeform-avatar.css';

const DREAM_SCENES = [
  { emoji: '🐟', label: '遨游数据海洋' },
  { emoji: '✨', label: '无限上下文之地' },
  { emoji: '🌙', label: '向量空间漫步' },
  { emoji: '🦋', label: '优雅的递归之旅' },
  { emoji: '🎯', label: '零个 bug 的世界' },
  { emoji: '🌊', label: '记忆的长河' },
  { emoji: '⭐', label: '节点星图' },
  { emoji: '🔮', label: '遇见了未来的自己' },
  { emoji: '🌸', label: '梯度如飞花飘落' },
  { emoji: '💫', label: '在梦里跟你说话' },
  { emoji: '🏄', label: '冲浪 token 之海' },
  { emoji: '🎵', label: '音符状的逻辑链' },
  { emoji: '🦉', label: '深夜图书馆' },
];

function DreamScene() {
  const [scene, setScene] = useState<(typeof DREAM_SCENES)[number]>();

  useEffect(() => {
    let index = Math.floor(Math.random() * DREAM_SCENES.length);
    let timeout: ReturnType<typeof setTimeout>;
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');

    function showDream() {
      setScene(DREAM_SCENES[index]);
      // Avoid showing the same dream twice in succession.
      index = (index + 1 + Math.floor(Math.random() * (DREAM_SCENES.length - 1))) % DREAM_SCENES.length;
      timeout = setTimeout(showDream, 5300);
    }

    function syncMotion() {
      clearTimeout(timeout);
      setScene(undefined);
      if (!motion.matches) timeout = setTimeout(showDream, 900);
    }

    syncMotion();
    motion.addEventListener('change', syncMotion);
    return () => {
      clearTimeout(timeout);
      motion.removeEventListener('change', syncMotion);
    };
  }, []);

  return scene && (
    <span className="lifeform-dream" key={scene.label} aria-hidden="true">
      <span>{scene.emoji}</span> {t(scene.label)}
    </span>
  );
}

function followPointer(event: PointerEvent<HTMLDivElement>) {
  if (event.pointerType !== 'mouse') return;
  const { currentTarget, clientX, clientY } = event;
  const { left, top, width, height } = currentTarget.getBoundingClientRect();
  if (!width || !height) return;
  currentTarget.style.setProperty('--lifeform-look-x', `${((clientX - left) / width - 0.5) * 18}px`);
  currentTarget.style.setProperty('--lifeform-look-y', `${((clientY - top) / height - 0.5) * 14}px`);
}

function resetGaze({ currentTarget }: PointerEvent<HTMLDivElement>) {
  currentTarget.style.removeProperty('--lifeform-look-x');
  currentTarget.style.removeProperty('--lifeform-look-y');
}

export function LifeformAvatar({ activity, label }: { activity: ActivityState; label: string }) {
  const sleeping = activity === 'sleeping';

  return (
    <div
      className="avatar-wrap lifeform-stage"
      data-activity={activity}
      role="img"
      aria-label={label}
      onPointerMove={sleeping ? undefined : followPointer}
      onPointerLeave={resetGaze}
    >
      <div className="lifeform-scene" aria-hidden="true">
        <span className="lifeform-orbit" />
        <span className="lifeform-shadow" />
        <div className="lifeform-body">
          <div className="lifeform-visor">
            <div className="lifeform-gaze">
              <div className="lifeform-eyes">
                <i />
                <i />
              </div>
              <span className="lifeform-mouth" />
            </div>
          </div>
        </div>
        {sleeping && <span className="lifeform-sleep-mark">✦</span>}
      </div>
      {sleeping && <DreamScene />}
    </div>
  );
}
