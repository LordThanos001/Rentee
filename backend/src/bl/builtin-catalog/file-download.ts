import type {
  ComponentContract,
  FallbackLocalization,
} from '../../../vendor/agentplace-a2ui/contract-schema.ts';
import {
  formatServerMessage,
  serverMessages,
} from '../../services/server-localization-messages.ts';

export const FILE_DOWNLOAD: ComponentContract = {
  component: 'FileDownload',
  purpose:
    'Compact download control for a produced file (PDF/DOCX/XLSX/PPTX/ZIP). Shows the filename, not the file contents or a prose explanation. Only reference files an actual result reported.',
  fallbackTemplate: fileDownloadFallback,
  props: {
    filename: {
      type: 'string',
      required: true,
      description: 'Filename shown in the compact control, truncated if long, e.g. "solar.pptx".',
    },
    path: {
      type: 'string',
      required: true,
      description:
        '`agent-storage:private/<name>` / `agent-storage:common/<name>`, or a public `https://` URL. For a code-executor deliverable use `agent-storage:private/<name>`.',
    },
  },
  publishes: {},
  actions: {},
};

function fileDownloadFallback(
  props: Record<string, unknown>,
  localization?: FallbackLocalization,
): string {
  const filename =
    typeof props.filename === 'string'
      ? props.filename
      : formatServerMessage(localization, serverMessages.genericFile);
  return `**${formatServerMessage(localization, serverMessages.fileReady, { filename })}**`;
}
