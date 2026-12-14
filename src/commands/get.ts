import { createAdapter } from '../adapters/factory.js';
import { formatOutput, printError, printValidationError } from '../output.js';
import { printTaskDetail } from './task.js';

const PREFIX_MAP: Record<string, string> = {
  TS: 'task',
  IS: 'issue',
  ID: 'idea',
  VB: 'vibe',
  IN: 'intent',
  MS: 'mission',
};

export function parsePrefix(id: string): { type: string; number: string } | null {
  const match = id.match(/^([A-Z]{2})-([a-z0-9]{6})$/);
  if (!match) return null;
  const type = PREFIX_MAP[match[1]!];
  if (!type) return null;
  return { type, number: match[2]! };
}

export async function getCommand(
  prefixedId: string,
  options: { json: boolean; area?: string },
): Promise<void> {
  const parsed = parsePrefix(prefixedId);

  if (!parsed) {
    const msg = `Invalid prefixed ID "${prefixedId}". Expected format: TS-xxxxxx, IS-xxxxxx, ID-xxxxxx, VB-xxxxxx, IN-xxxxxx, or MS-xxxxxx`;
    printValidationError(msg, options.json);
    return;
  }

  try {
    const client = await createAdapter(options.area);

    switch (parsed.type) {
      case 'task': {
        const response = await client.getTaskByNumber(parsed.number);
        if (options.json) {
          console.log(formatOutput(response, true));
        } else {
          printTaskDetail(response as any);
        }
        break;
      }
      case 'issue': {
        const response = await client.getIssue(parsed.number);
        if (options.json) {
          console.log(formatOutput(response, true));
        } else {
          const issue = (response as any).data;
          const displayNum = issue.display_number ?? `IS-${issue.issue_number}`;
          console.log(`Issue: ${issue.title} [${displayNum}]`);
          console.log(`Severity: ${issue.severity}  Status: ${issue.status}`);
          if (issue.related_task_id) console.log(`Related Task: ${issue.related_task_id}`);
          if (issue.resolved_by_task_id) console.log(`Resolved By Task: ${issue.resolved_by_task_id}`);
          console.log(`\nDescription:\n${issue.description}`);
          if (issue.resolution) console.log(`\nResolution:\n${issue.resolution}`);
        }
        break;
      }
      case 'idea': {
        const response = await client.getIdea(parsed.number);
        if (options.json) {
          console.log(formatOutput(response, true));
        } else {
          const idea = (response as any).data;
          const displayNum = idea.display_number ?? `ID-${idea.idea_number}`;
          const titleLine = idea.title ? `Idea: ${idea.title} [${displayNum}]` : `Idea: ${displayNum}`;
          console.log(titleLine);
          console.log(`Priority: ${idea.priority ?? '-'}  Status: ${idea.status}`);
          if (idea.created_by) console.log(`Author: ${idea.created_by.name}`);
          console.log(`\nContent:\n${idea.content}`);
        }
        break;
      }
      case 'vibe': {
        const response = await client.getVibe(parsed.number);
        if (options.json) {
          console.log(formatOutput(response, true));
        } else {
          const vibe = (response as any).data;
          console.log(`Vibe: ${vibe.title ?? '(untitled)'} [VB-${parsed.number}]`);
          console.log(`Type: ${vibe.type}`);
          console.log(`\nContent:\n${vibe.content}`);
        }
        break;
      }
      case 'intent': {
        const response = await client.getIntent(prefixedId);
        if (options.json) {
          console.log(formatOutput(response, true));
        } else {
          const intent = (response as any).data;
          console.log(`Intent: ${intent.name} [${intent.display_number ?? prefixedId}]`);
          console.log(`Status: ${intent.status}`);
          if (intent.orbit_id) console.log(`Orbit: ${intent.orbit_id}`);
          if (intent.mission_id) console.log(`Mission: ${intent.mission_id}`);
          if (intent.outcome) console.log(`\nOutcome:\n${intent.outcome}`);
          if (intent.design) console.log(`\nDesign:\n${intent.design}`);
          if (intent.plan) console.log(`\nPlan:\n${intent.plan}`);
        }
        break;
      }
      case 'mission': {
        const response = await client.getMission(prefixedId);
        if (options.json) {
          console.log(formatOutput(response, true));
        } else {
          const mission = (response as any).data;
          console.log(`Mission: ${mission.name} [${mission.display_number ?? prefixedId}]`);
          console.log(`Status: ${mission.status}`);
          if (mission.start_date) console.log(`Start: ${mission.start_date}`);
          if (mission.end_date) console.log(`End: ${mission.end_date}`);
          if (mission.description) console.log(`\nDescription:\n${mission.description}`);
          if (mission.outcome) console.log(`\nOutcome:\n${mission.outcome}`);
        }
        break;
      }
    }
  } catch (error) {
    printError(error, options.json);
    process.exitCode = 1;
  }
}
