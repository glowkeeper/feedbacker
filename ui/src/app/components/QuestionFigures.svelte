<script lang="ts">
  import { figureDescriptions, loadQuizFigure, type QuizFigure, type Workspace } from "../../core/index.ts";

  let { workspace, figures }: { workspace: Workspace; figures: QuizFigure[] } = $props();

  let urls: string[] = $state([]);
  let described = $state<Map<string, string>>(new Map()); // what the educator says each picture shows
  $effect(() => {
    figureDescriptions(workspace).then((d) => (described = d), () => {});
  });

  // The pictures are read from the workspace; the addresses made for them are given back when they are no longer shown.
  $effect(() => {
    const wanted = figures.map((f) => f.sha256);
    let made: string[] = [];
    let current = true;
    (async () => {
      const found: string[] = [];
      for (const sha of wanted) {
        const bytes = await loadQuizFigure(workspace, sha);
        if (bytes) found.push(URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "image/png" })));
      }
      if (current) {
        made = found;
        urls = found;
      } else found.forEach((u) => URL.revokeObjectURL(u));
    })();
    return () => {
      current = false;
      made.forEach((u) => URL.revokeObjectURL(u));
    };
  });
</script>

{#each urls as url, i (url)}
  {@const said = described.get(figures[i]?.sha256 ?? "")}
  <figure class="question-figure">
    <img src={url} alt={said ? `Picture ${i + 1} of ${urls.length} in the question, as you described it: ${said}` : `Picture ${i + 1} of ${urls.length} in the question. The source gives no description of it, so it is not described here: see the original attempt review, or describe it on the Anonymisation step.`} />
  </figure>
{/each}
