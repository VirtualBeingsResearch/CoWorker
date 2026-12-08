import { useEffect, useRef } from 'react';

export function useFollowTail(content: unknown) {
  const tailRef = useRef<HTMLDivElement | null>(null);
  const following = useRef(true);

  useEffect(() => {
    const node = tailRef.current;
    if (node && following.current) node.scrollTop = node.scrollHeight;
  }, [content]);

  function onTailScroll() {
    const node = tailRef.current;
    if (node) following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
  }

  return { tailRef, onTailScroll };
}
