import type { ReviewSession } from '../../session.ts';
import type { WorkbenchAction, WorkbenchState } from '../workbench/shared.ts';
import type { installBitstreamControls } from '../bitstream-controls.ts';
import { msg, t } from '../../i18n.ts';

type Controls = ReturnType<typeof installBitstreamControls>;
type Inputs = Parameters<typeof installBitstreamControls>;
type Loader = () => Promise<Pick<typeof import('../bitstream-controls.ts'), 'installBitstreamControls'>>;

/** The overlay has no work to do until explicitly enabled. Keep the trigger
 * accessible while the optional inspector and prediction readers are unloaded. */
export function installLazyOverlay(session: ReviewSession, canvases: Inputs[1], hooks: Inputs[2], trigger: HTMLButtonElement,
  act: WorkbenchAction, load: Loader = () => import('../bitstream-controls.ts')) {
  let controller: Controls | undefined, loading: Promise<void> | undefined;
  let action: ((panel: Controls) => void) | undefined, disposed = false;
  function ensure(next: (panel: Controls) => void) {
    if (disposed) return;
    if (controller) { next(controller); return; }
    action = next;
    if (loading) return;
    trigger.setAttribute('aria-busy', 'true');
    loading = load().then(module => {
      if (disposed || !action) return;
      controller = module.installBitstreamControls(session, canvases, hooks);
      controller.render(session.getViewState());
      action(controller);
    }).catch(error => {
      if (!disposed) return act(() => { throw error; }, 'analysis.overlay');
    }).finally(() => {
      action = undefined;
      loading = undefined;
      if (!disposed) trigger.removeAttribute('aria-busy');
    });
  }
  trigger.onclick = () => {
    if (loading && action) action = undefined;
    else ensure(panel => panel.setOpen(true));
  };
  return {
    render(state: WorkbenchState) {
      if (controller) return controller.render(state);
      trigger.disabled = !state.tracks.some(track => !track.failure);
      if (trigger.disabled) action = undefined;
    },
    inspectQuality(...args: Parameters<Controls['inspectQuality']>) {
      const track = session.getViewState().tracks.find(t => t.slot === args[0]);
      if (!track) return;
      ensure(panel => {
        if (session.getViewState().tracks.some(t => t.slot === track.slot && t.sourceGen === track.sourceGen)) panel.inspectQuality(...args);
      });
    },
    localize() {
      if (controller) return controller.localize();
      trigger.setAttribute('aria-label', t(msg('bitstream.overlayControls', '分析遮罩')));
    },
    dispose() {
      disposed = true;
      action = undefined;
      trigger.onclick = null;
      trigger.removeAttribute('aria-busy');
      controller?.dispose();
    },
  };
}
