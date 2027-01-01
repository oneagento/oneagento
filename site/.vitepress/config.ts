import { defineConfig } from 'vitepress';

// The documentation site. Pages are plain Markdown, so they read well on GitHub too.
// `reference/` is generated from the code (`npm run docs:reference`).
export default defineConfig({
  title: 'OneAgento',
  description: 'One agent runtime, configured into the agent you need',
  lang: 'en',
  cleanUrls: true,
  // No icon yet; without this line browsers ask for one that is not there.
  head: [['link', { rel: 'icon', href: 'data:,' }]],
  // Addresses of an agent on your own machine are not links to check.
  ignoreDeadLinks: 'localhostLinks',
  // They are examples to copy, not pages to visit.
  markdown: { linkify: false },
  themeConfig: {
    nav: [
      { text: 'Start', link: '/tutorial/first-agent' },
      { text: 'How to', link: '/how-to/' },
      { text: 'Reference', link: '/reference/settings' },
      { text: 'Explained', link: '/explanation/how-it-works' },
    ],
    sidebar: [
      { text: 'Start', items: [{ text: 'Your first agent in 10 minutes', link: '/tutorial/first-agent' }] },
      {
        text: 'How to',
        items: [
          { text: 'All guides', link: '/how-to/' },
          { text: 'Use the web app', link: '/how-to/web-app' },
          { text: 'Choose models', link: '/how-to/models' },
          { text: 'Decide what the agent may do', link: '/how-to/permissions' },
          { text: 'Add tools with MCP', link: '/how-to/mcp' },
          { text: 'Answer from your documents', link: '/how-to/knowledge' },
          { text: 'Put a chatbot on a website', link: '/how-to/public-chatbot' },
          { text: 'Let it work by itself', link: '/how-to/automation' },
          { text: 'Get notified', link: '/how-to/notifications' },
          { text: 'Talk on Telegram or Discord', link: '/how-to/chat-channels' },
          { text: 'Write a client', link: '/how-to/clients' },
          { text: 'Connect agents to each other', link: '/how-to/other-agents' },
          { text: 'Let people sign in', link: '/how-to/sign-in' },
          { text: 'Prove it is your agent', link: '/how-to/prove-identity' },
          { text: 'Let your system see the messages', link: '/how-to/message-hooks' },
          { text: 'Write a plugin', link: '/how-to/plugins' },
          { text: 'Test your agent', link: '/how-to/evals' },
          { text: 'Run it on a server', link: '/how-to/server' },
          { text: 'Run it behind an API gateway', link: '/how-to/api-gateway' },
          { text: 'Back up and upgrade', link: '/how-to/backup' },
          { text: 'Move from the Python version', link: '/how-to/from-python' },
        ],
      },
      {
        text: 'Reference',
        items: [
          { text: 'Settings', link: '/reference/settings' },
          { text: 'Commands', link: '/reference/commands' },
          { text: 'Profiles', link: '/reference/profiles' },
          { text: 'Tools', link: '/reference/tools' },
          { text: 'HTTP API', link: '/reference/http-api' },
          { text: 'Live events', link: '/reference/events' },
        ],
      },
      {
        text: 'Explained',
        items: [
          { text: 'How it works', link: '/explanation/how-it-works' },
          { text: 'Where a setting comes from', link: '/explanation/configuration' },
          { text: 'Who may do what', link: '/explanation/security' },
          { text: 'What it remembers', link: '/explanation/memory' },
        ],
      },
    ],
    outline: [2, 3],
    search: { provider: 'local' },
  },
});
