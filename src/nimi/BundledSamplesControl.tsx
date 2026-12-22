import { CollapsableControls, type CollapsableState } from '@molstar/plugin-ui/controls/collapsable';
import { Button } from '@molstar/plugin-ui/controls/common';
import type { Viewer } from '@molstar/viewer/app';
import {
  BUNDLED_SAMPLE_STRUCTURES,
  type BundledSampleStructure,
  loadBundledSample,
} from './sample-structures.js';

interface BundledSamplesState {
  busyKey: string | null;
}

export function createBundledSamplesControl(viewer: Viewer) {
  return class BundledSamplesControl extends CollapsableControls<{}, BundledSamplesState> {
    protected defaultState(): BundledSamplesState & CollapsableState {
      return {
        isCollapsed: false,
        header: 'Sample Structures',
        description: 'Offline',
        busyKey: null,
      };
    }

    private handleLoad = async (sample: BundledSampleStructure) => {
      if (this.state.busyKey) return;
      this.setState({ busyKey: sample.key });
      try {
        await loadBundledSample(viewer, sample);
      } catch (err) {
        this.plugin.log.error(`Failed to load sample ${sample.entryId}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        this.setState({ busyKey: null });
      }
    };

    protected renderControls() {
      return (
        <div style={{ padding: '4px 0', display: 'flex', flexDirection: 'column', gap: '4px' }}>
          {BUNDLED_SAMPLE_STRUCTURES.map((sample) => (
            <Button
              key={sample.key}
              title={sample.description}
              disabled={this.state.busyKey !== null}
              onClick={() => void this.handleLoad(sample)}
              style={{ textAlign: 'left', paddingLeft: '8px', paddingRight: '8px' }}
            >
              {this.state.busyKey === sample.key ? `Loading ${sample.entryId}…` : sample.label}
            </Button>
          ))}
        </div>
      );
    }
  };
}
