<script lang="ts">
  import { chooseNoRubric, clearNoRubric, loadNoRubric, RUBRIC, type Workspace } from "../../core/index.ts";
  import { problemsOf } from "../forms.ts";
  import Problems from "./Problems.svelte";

  /** The educator's statement that no rubric was supplied for a quiz; the report says so. The same record wherever it is made. */
  let { workspace, onChanged }: { workspace: Workspace; onChanged: () => void | Promise<void> } = $props();

  let said = $state(false);
  let supplied = $state(false);
  let busy = $state(false);
  let problems: string[] = $state([]);

  async function refresh() {
    [said, supplied] = await Promise.all([loadNoRubric(workspace).then((r) => r !== null), workspace.exists(RUBRIC)]);
  }
  $effect(() => {
    refresh().catch((err) => (problems = problemsOf(err)));
  });

  async function change(event: Event) {
    const box = event.currentTarget as HTMLInputElement;
    if (busy) return void (box.checked = said);
    busy = true;
    problems = [];
    try {
      if (box.checked) await chooseNoRubric(workspace);
      else await clearNoRubric(workspace);
      await Promise.all([onChanged(), refresh()]);
    } catch (err) {
      problems = problemsOf(err);
      box.checked = said;
    } finally {
      busy = false;
    }
  }
</script>

<Problems {problems} />
<label class="check"><input type="checkbox" checked={said && !supplied} disabled={supplied} onchange={change} /> No rubric was supplied{supplied ? " (one has been imported)" : ""}</label>
