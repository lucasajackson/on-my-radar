import { useLayoutEffect, useRef } from 'react';
import { ArrowLeft } from 'lucide-react';
import { useSession } from '../lib/session';
import { switchWorkspace } from '../lib/workspace';

/**
 * Shown over every frame, an extension frame's included, while the workspace is switched off: everything in
 * it is kept and can be read, and nothing new can be written. It pushes the frame down by its own
 * height (`--ws-banner-h`, used by `.app-shell`), so it never sits on top of anything.
 */
export function WorkspaceBanner() {
  const { workspace } = useSession();
  const node = useRef<HTMLDivElement>(null);
  const off = workspace?.state === 'read_only';
  useLayoutEffect(() => {
    const el = node.current;
    if (!el) return;
    const root = document.documentElement;
    const size = () => root.style.setProperty('--ws-banner-h', `${el.offsetHeight}px`);
    size();
    const watch = new ResizeObserver(size);
    watch.observe(el);
    return () => {
      watch.disconnect();
      root.style.removeProperty('--ws-banner-h');
    };
  }, [off]);
  if (!workspace || !off) return null;
  return (
    <div ref={node} className="workspace-banner" role="status">
      {workspace.name} is switched off. Everything is kept, and you can still read it.
    </div>
  );
}

/** On a phone, which workspace this is and the way back to Personal. The sidebar has it on a desktop. */
export function WorkspaceBar() {
  const { workspace } = useSession();
  if (!workspace) return null;
  return (
    <div className="workspace-bar lg:hidden">
      <span className="truncate font-medium">{workspace.name}</span>
      <button className="btn btn-ghost" onClick={() => void switchWorkspace(null, '/')}>
        <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        Personal
      </button>
    </div>
  );
}
