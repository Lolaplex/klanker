import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { quietLocalProxyOptions } from "./src/lib/viteProxy";

const relay = process.env.VITE_RELAY_URL || "http://127.0.0.1:8787";

export default defineConfig({
  plugins: [react()],
  optimizeDeps: {
    // Pre-bundle @base-ui/react subpath exports up front so adding a new
    // subpath never triggers a mid-boot 504 Outdated Optimize Dep in tauri dev.
    include: [
      "@base-ui/react/dialog",
      "@base-ui/react/drawer",
      "@base-ui/react/popover",
      "@base-ui/react/select",
      "@base-ui/react/switch",
      "@base-ui/react/tabs",
    ],
  },
  build: {
    reportCompressedSize: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const pkg = /node_modules[\/](?:\.pnpm[\/][^\/]+[\/]node_modules[\/])?((?:@[^\/]+[\/])?[^\/]+)/.exec(id)?.[1] || "";
          if (pkg === "react" || pkg === "react-dom" || pkg === "scheduler") return "vendor-react";
          if (
            pkg === "katex" || pkg === "rehype-katex" || pkg === "remark-math" ||
            pkg === "micromark-extension-math" || pkg === "mdast-util-math"
          ) return "katex";
          if (
            pkg === "react-markdown" || pkg === "unified" || pkg === "vfile" || pkg === "vfile-message" ||
            pkg === "bail" || pkg === "trough" || pkg === "extend" || pkg === "devlop" || pkg === "parse5" ||
            pkg === "is-plain-obj" || pkg === "zwitch" || pkg === "entities" || pkg === "stringify-entities" ||
            pkg === "decode-named-character-reference" || pkg === "html-url-attributes" || pkg === "html-void-elements" ||
            pkg === "property-information" || pkg === "web-namespaces" || pkg === "space-separated-tokens" ||
            pkg === "comma-separated-tokens" || pkg.startsWith("character-entities") ||
            pkg.startsWith("remark-") || pkg.startsWith("rehype-") || pkg.startsWith("micromark") ||
            pkg.startsWith("mdast") || pkg.startsWith("hast") || pkg.startsWith("unist") ||
            pkg.startsWith("prism") || pkg.startsWith("refractor")
          ) return "markdown";
          if (/[\/]src[\/]components[\/]workbench[\/]/.test(id)) return "workbench";
        },
      },
    },
  },
  server: {
    port: 1420,
    strictPort: true,
    proxy: {
      "/v1": quietLocalProxyOptions(relay),
      "/health": quietLocalProxyOptions(relay),
    },
  },
});
