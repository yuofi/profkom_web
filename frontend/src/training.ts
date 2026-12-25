import { practiceMode } from "./utils/demoData";

// The application and its browser router load only after the training route
// has been chosen. main mounts React only after installing the local adapter.
if (!practiceMode) {
  location.replace("/materials");
} else {
  history.replaceState(null, "", practiceMode === "tracker" ? "/tasks?mine=true&unfinished=true" : "/");
  void import("./main");
}
