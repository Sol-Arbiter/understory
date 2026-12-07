import type { Dispatch, SetStateAction } from "react";
import type { AppConfig, Concept, ConformanceReport, LogEntry, ProfileInfo, SearchHit, TreeNode } from "./api";
import type { View } from "./components/Content";

/** Everything both layout shells need; owned by App. */
export interface Workspace {
  tree: TreeNode | null;
  config: AppConfig | null;
  report: ConformanceReport | null;
  log: LogEntry[];
  view: View;
  setView: Dispatch<SetStateAction<View>>;
  concept: Concept | null;
  query: string;
  setQuery: (q: string) => void;
  hits: SearchHit[] | null;
  chatOpen: boolean;
  setChatOpen: Dispatch<SetStateAction<boolean>>;
  error: string | null;
  profile: ProfileInfo | null;
  graphRefreshKey: number;
  openConcept: (path: string) => void;
  onMutation: () => void;
  switchProfile: () => void;
}
