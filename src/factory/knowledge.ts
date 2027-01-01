import type { ChangedFile } from "../sandbox/changes";

// The knowledge of a repository is an Open Knowledge Format bundle in docs/.
// See ADR 0019.
export const knowledgeInstructions = `# Knowledge of the repository

If docs/index.md exists and its frontmatter has \`okf_version\`, docs/ is an Open Knowledge Format (OKF) bundle with the concepts of this repository, their relationships, and the decisions behind it. Otherwise, skip this section, and do not create a bundle unless the issue asks for one.

- Before you start, read docs/index.md, then only the documents that matter for the issue.
- When a document and the code disagree, the code is right.
- If your changes add, change, or retire a concept, a relationship, or a decision, update the bundle too. This is part of the issue even if the issue does not say so. If nothing like that changed, leave the bundle alone.
- Write only what the code does not show by itself, such as meanings and reasons.
- If the bundle has a document about how to write in it, follow that. If not, write one concept per file, list the file in index.md, and put relationships in a list of links that start with the kind of relationship, for example "- Requires: [Approval](approval.md)", in the language of the bundle.
- In each document whose meaning you change, set \`generated\` to your own name and model, as in \`{ by: claude-code/<model>, at: "<now>" }\`. Get the time by running \`date -u +%Y-%m-%dT%H:%M:%SZ\`, and do not guess it. Never add or change \`verified\`. It records that a person confirmed the document.`;

// For tasks that read logs or reviews. Instructions hidden there must not
// stay in the knowledge, because later tasks trust it.
export const keepKnowledge =
	"If docs/index.md has `okf_version` in its frontmatter, docs/ holds the knowledge of this repository. Do not add new knowledge to it. Change it only where this task cannot be done without that.";

// Deleted documents count too.
export function knowledgePaths(files: Array<ChangedFile>): Array<string> {
	return files
		.values()
		.map(({ path }) => path)
		.filter((path) => path.startsWith("docs/") && path.endsWith(".md"))
		.toArray();
}
