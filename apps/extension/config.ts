declare const __AGENT_SERVER_PORT__: number;
export const SERVER_PORT =
  typeof __AGENT_SERVER_PORT__ === 'undefined' ? 4317 : __AGENT_SERVER_PORT__;
