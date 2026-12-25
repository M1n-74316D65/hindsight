/** Mistral Vibe `post_agent`: retain the normalized session transcript without stdout. */
import { runHarnessRetain } from "./harness/hook-lifecycle";

void runHarnessRetain("vibe");
