import { App as CommitteeApp } from "./App";
import { LiveDebate } from "./LiveDebate";

export function RootApp() {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get("mode");
  const console = mode === "live" || mode === "console";
  return console ? <LiveDebate demo={params.get("demo") === "1"} /> : <CommitteeApp />;
}
