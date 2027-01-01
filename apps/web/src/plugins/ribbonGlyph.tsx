import {
  Activity, BookOpen, Calendar, FileText, Globe, Hammer, Image as ImageIcon, LayoutGrid, Mail, Map as MapIcon,
  Monitor, PenTool, Puzzle, Terminal, Mic,
} from "lucide-react";
import type { PluginIcon } from "./types";

const SYMBOL_ICONS: Record<string, typeof Activity> = {
  activity: Activity, "book-open": BookOpen, calendar: Calendar, globe: Globe, hammer: Hammer, mail: Mail,
  "layout-grid": LayoutGrid, map: MapIcon, monitor: Monitor, "pen-tool": PenTool,
  terminal: Terminal, mic: Mic, image: ImageIcon, notes: FileText,
};

export function RibbonGlyph({ icon, assetBase, className = "h-4 w-4" }: { icon?: PluginIcon; assetBase?: string; className?: string }) {
  if (icon?.kind === "image" && assetBase) {
    return <img src={`${assetBase}/${icon.value.replace(/^\.\//, "")}`} alt="" className={className} />;
  }
  if (icon?.kind === "svg" && assetBase) {
    return <img src={`${assetBase}/${icon.value.replace(/^\.\//, "")}`} alt="" className={className} />;
  }
  const Cmp = (icon?.kind === "symbol" && SYMBOL_ICONS[icon.value]) || Puzzle;
  return <Cmp className={className} />;
}
