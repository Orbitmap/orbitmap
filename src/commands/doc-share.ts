import { createAdapter } from '../adapters/factory.js';
import { confirmWriteTarget } from '../write-target.js';
import { formatOutput, printSuccess } from '../output.js';
import { printDocumentError } from './doc-errors.js';

interface ShareResponse {
  data: {
    shared: boolean;
    document_id: string;
    area_id: string;
    restricted_to_agents: string[];
    /** The document's scope AFTER the share — `area` once it is linked to at least one. */
    scope?: 'workspace' | 'area';
  };
}

interface UnshareResponse {
  data: {
    unshared: boolean;
    document_id: string;
    area_id: string;
    /**
     * The document's scope AFTER the detach: `workspace` when that was its last
     * area. Optional here on purpose — a server that predates the field simply says nothing
     * and the CLI stays quiet rather than guessing at a re-scope that may not have happened.
     */
    scope?: 'workspace' | 'area';
  };
}

interface VisibilityResponse {
  data: {
    document_id: string;
    area_id: string;
    // This route answers `agent_ids`, NOT the `restricted_to_agents` that the
    // share route returns. Reading the share route's key here would throw a
    // TypeError on every successful non-JSON run.
    agent_ids: string[];
  };
}

export async function docShareCommand(
  documentId: string,
  areaId: string,
  options: { json: boolean; area?: string; agents?: string },
): Promise<void> {
  const agentIds = options.agents
    ? options.agents.split(',').map((s) => s.trim())
    : undefined;

  try {
    await confirmWriteTarget('share document', options, 'existing');
    const client = await createAdapter(options.area);
    const response = (await client.shareDocument(
      documentId,
      areaId,
      agentIds,
    )) as ShareResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const restriction =
      response.data.restricted_to_agents.length > 0
        ? ` (restricted to ${response.data.restricted_to_agents.length} agent(s))`
        : '';
    printSuccess(
      `Document ${documentId} shared with area ${areaId}${restriction}.`,
      false,
    );
  } catch (error) {
    printDocumentError(error, options.json);
    process.exitCode = 1;
  }
}

export async function docUnshareCommand(
  documentId: string,
  areaId: string,
  options: { json: boolean; area?: string; confirmWorkspaceScope?: boolean },
): Promise<void> {
  try {
    await confirmWriteTarget('unshare document', options, 'existing');
    const client = await createAdapter(options.area);
    const response = (await client.unshareDocument(
      documentId,
      areaId,
      options.confirmWorkspaceScope,
    )) as UnshareResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    // Detaching the last area RE-SCOPES the document to the workspace and drops that
    // share's per-agent restrictions. Saying only "unshared" would hide a change of scope
    // behind a routine-sounding line.
    const rescoped =
      response.data.scope === 'workspace'
        ? ' It was the last area, so the document is now workspace-level: reachable from ' +
          'every area, and no longer restricted to specific agents.'
        : '';
    printSuccess(
      `Document ${documentId} unshared from area ${areaId}.${rescoped}`,
      false,
    );
  } catch (error) {
    printDocumentError(error, options.json);
    process.exitCode = 1;
  }
}

export async function docVisibilityCommand(
  documentId: string,
  areaId: string,
  options: { json: boolean; area?: string; agents?: string },
): Promise<void> {
  const agentIds = options.agents
    ? options.agents.split(',').map((s) => s.trim())
    : [];

  try {
    await confirmWriteTarget('set document visibility', options, 'existing');
    const client = await createAdapter(options.area);
    const response = (await client.setDocumentVisibility(
      documentId,
      areaId,
      agentIds,
    )) as VisibilityResponse;

    if (options.json) {
      console.log(formatOutput(response, true));
      return;
    }

    const agentIdsInResponse = response.data.agent_ids ?? [];
    const restriction =
      agentIdsInResponse.length > 0
        ? `Restricted to ${agentIdsInResponse.length} agent(s).`
        : 'All agents can access.';
    printSuccess(
      `Visibility updated for document ${documentId} in area ${areaId}. ${restriction}`,
      false,
    );
  } catch (error) {
    printDocumentError(error, options.json);
    process.exitCode = 1;
  }
}
