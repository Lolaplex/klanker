import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { quietLocalProxyOptions } from "./src/lib/viteProxy";

const relay = process.env.VITE_RELAY_URL || "http://127.0.0.1:8787";

// All supported targets (Chromium, Firefox, Safari, WebView2, WKWebView)
// support WOFF2; KaTeX's legacy .ttf and .woff fallbacks add ~798 KB of dead
// bytes to web dist, PyPI wheel, Docker image, and desktop installers.
function stripLegacyKatexFonts(): Plugin {
  return {
    name: "strip-legacy-katex-fonts",
    enforce: "post",
    generateBundle(_options, bundle) {
      for (const key of Object.keys(bundle)) {
        if (/KaTeX_.*\.(?:ttf|woff)$/i.test(key)) {
          delete bundle[key];
        }
      }
      for (const item of Object.values(bundle)) {
        if (item.type === "asset" && item.fileName.endsWith(".css") && typeof item.source === "string") {
          item.source = item.source
            .replace(/,\s*url\([^)]*KaTeX_[^)]*\.(?:woff|ttf)[^)]*\)\s*format\([^)]*\)/gi, "")
            .replace(/url\([^)]*KaTeX_[^)]*\.(?:woff|ttf)[^)]*\)\s*format\([^)]*\)\s*,\s*/gi, "");
        }
      }
    },
  };
}

// Every file of the build, so the service worker can fetch a new version whole
// before it switches over (public/sw.js).
function assetList(): Plugin {
  return {
    name: "asset-list",
    enforce: "post",
    generateBundle(_options, bundle) {
      const files = Object.keys(bundle).filter((file) => file.startsWith("assets/")).map((file) => `/${file}`);
      this.emitFile({ type: "asset", fileName: "assets.json", source: JSON.stringify(files) });
    },
  };
}

export default defineConfig({
  plugins: [react(), stripLegacyKatexFonts(), assetList()],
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
          // The chip and its facts are in the header, so they belong to the entry.
          if (/[\/]src[\/]components[\/]workspace[\/](?!WorkspaceChip|facts)/.test(id)) return "workspace";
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
