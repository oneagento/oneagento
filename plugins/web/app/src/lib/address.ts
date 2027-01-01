/** The agent is one level above its pages, which may be below the path of a gateway: https://api.example.com/support/1.0/ui/ */
export const agentAbove = (page: string): string => new URL("..", page).href.replace(/\/+$/, "");

/**
 * The name under which the page of this agent keeps something in the browser. A browser keeps one store per website, and
 * behind a gateway several agents can share one website: the access to one of them must not be sent to another.
 */
export const keyFor = (agent: string, key: string): string => {
  const path = new URL(agent).pathname.replace(/\/+$/, "");
  return path ? `${path}:${key}` : key;
};
