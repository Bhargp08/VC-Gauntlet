import { App as CommitteeApp } from "./App";
import { LiveDebate } from "./LiveDebate";

export function RootApp() {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get("mode");
  const committee = mode === "committee" || mode === "demo";
  return committee ? <CommitteeApp /> : <LiveDebate demo={params.get("demo") === "1"} />;
}
