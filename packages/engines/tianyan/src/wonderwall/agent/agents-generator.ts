/**
 * Agent generator — creates agents from CSV/JSON config files.
 * Translated from wonderwall/social_agent/agents_generator.py
 */
import * as fs from 'fs';
import { Channel } from '../platform/channel.js';
import { AgentGraph } from './agent-graph.js';
import { SocialAgent, UserInfo, SocialAgentConfig } from './social-agent.js';
import { BaseEnvironment } from '../simulations/base.js';
import type { LlmGateway } from '../../services/llm/gateway.js';

export interface AgentRow {
  user_char: string;
  username: string;
  description: string;
  [key: string]: unknown;
}

export async function generateAgents(
  agentInfoPath: string,
  channel: Channel,
  llmService: LlmGateway,
  environment: BaseEnvironment,
  agentGraph: AgentGraph,
  defaultSystemMessage: string,
  availableActions: string[] = [],
): Promise<AgentGraph> {
  // Read agent info from CSV or JSON
  const content = fs.readFileSync(agentInfoPath, 'utf-8');
  let agentInfo: AgentRow[];

  if (agentInfoPath.endsWith('.json')) {
    agentInfo = JSON.parse(content);
  } else {
    // Simple CSV parser
    const lines = content.split('\n').filter((l) => l.trim());
    const headers = lines[0].split(',').map((h) => h.trim());
    agentInfo = lines.slice(1).map((line) => {
      const values = parseCSVLine(line);
      const row: Record<string, unknown> = {};
      headers.forEach((h, i) => {
        row[h] = values[i] || '';
      });
      return row as unknown as AgentRow;
    });
  }

  const signUpList: Array<{
    agentId: number;
    userName: string;
    name: string;
    description: string;
  }> = [];

  for (let agentId = 0; agentId < agentInfo.length; agentId++) {
    const info = agentInfo[agentId];
    const profile: Record<string, unknown> = {
      nodes: [],
      edges: [],
      other_info: { user_profile: info.user_char },
    };

    const userInfo: UserInfo = {
      name: info.username || '',
      userName: info.username || '',
      bio: info.description || '',
      personality: info.user_char || '',
    };

    const config: SocialAgentConfig = {
      agentId,
      userInfo,
      channel,
      llmService,
      environment,
      systemMessage: defaultSystemMessage,
      availableActions,
      agentGraph,
    };

    const agent = new SocialAgent(config);
    agentGraph.addAgent(agentId, agent);

    signUpList.push({
      agentId,
      userName: userInfo.userName,
      name: userInfo.name,
      description: userInfo.bio,
    });
  }

  return agentGraph;
}

function parseCSVLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      inQuotes = !inQuotes;
    } else if (char === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  result.push(current.trim());
  return result;
}
