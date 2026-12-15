import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { defineConfig } from "blume";

const DOCS_ROOT = NodePath.resolve(import.meta.dirname, "../../docs/user");

// The sidebar follows the "Documentation index" section of README.md.
function sidebarFromReadme() {
  const readme = NodeFS.readFileSync(NodePath.join(DOCS_ROOT, "README.md"), "utf8");
  const groups: { label: string; items: string[] }[] = [];
  let inIndex = false;
  for (const rawLine of readme.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^##\s+Documentation index$/i.test(line)) {
      inIndex = true;
      continue;
    }
    if (!inIndex) continue;
    if (/^##\s/.test(line)) break;
    const heading = /^###\s+(.+)$/.exec(line);
    if (heading?.[1]) {
      groups.push({ label: heading[1], items: [] });
      continue;
    }
    const slug = /^-\s+\[[^\]]+\]\(\.\/([^)#]+)\.md/.exec(line)?.[1];
    if (slug) groups.at(-1)?.items.push(`/${slug}`);
  }
  return ["/", ...groups];
}

export default defineConfig({
  title: "GabCode Docs",
  description:
    "How to install, use, and run GabCode, the open-source control plane for coding agents.",
  logo: { image: "/logo.svg", text: "GabCode", href: "https://gabcode.dev" },
  github: { owner: "gabrielbrunop", repo: "gabcode", dir: "apps/docs" },
  theme: { mode: "dark", toggle: false },
  content: { root: DOCS_ROOT },
  navigation: {
    sidebar: sidebarFromReadme(),
    actions: [
      { href: "https://github.com/gabrielbrunop/gabcode/releases/latest", label: "Download" },
    ],
    // The footer lists GitHub as a text link.
    repo: false,
  },
  footer: {
    copyright: `© ${new Date().getFullYear()} GabCode · MIT licensed`,
    links: [
      { label: "GitHub", href: "https://github.com/gabrielbrunop/gabcode" },
      { label: "Download", href: "https://github.com/gabrielbrunop/gabcode/releases/latest" },
      {
        label: "Security",
        href: "https://github.com/gabrielbrunop/gabcode/blob/main/SECURITY.md",
      },
    ],
  },
  ai: { openInChat: false },
  feedback: false,
  // The gabcode.dev site serves the site-wide robots.txt.
  seo: { robots: false },
  deployment: { site: "https://gabcode.dev", base: "/docs" },
});
