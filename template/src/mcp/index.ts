export interface McpConfig {
  transport: 'stdio' | 'streamable-http';
  command?: string[];
  url?: string;
  env?: Record<string, string>;
}

const config: McpConfig = {
  transport: 'stdio',
  command: ['bun', './mcp/server.js'],
};

export default config;
