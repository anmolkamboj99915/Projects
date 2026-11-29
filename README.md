# Autonomous Development Agent

A mobile-friendly, bounded coding runner. It uses the OpenAI API to propose unified patches, applies them on a dedicated Git branch, pushes commits, and opens a pull request for human review.

## Important limitations
- This does not read, send messages to, or control existing ChatGPT account conversations. Provide the relevant project context in the dashboard task field.
- This is a lightweight patch-based agent, not Codex. It may not be suitable for complex multi-file changes.
- It does not execute arbitrary project build/test commands. It performs Git diff validation; run the project's real tests before merging.
- Render free web services may spin down while idle and are not guaranteed for continuous overnight use. Use an always-on paid instance for reliable 24/7 operation.
- It never merges PRs or deploys project code automatically.

## Deployment
1. Push this repository to GitHub.
2. Create a Render web service from the repository (or use the Blueprint).
3. Set OPENAI_API_KEY to an OpenAI Platform API key. API billing is separate from ChatGPT.
4. Set GITHUB_TOKEN to a fine-grained GitHub token scoped only to target repos: Contents read/write, Pull requests read/write, Metadata read-only.
5. Set a strong DASHBOARD_PASSWORD.
6. Open the service URL on your phone. Enter the password, repository (owner/name), and development goal.

Never commit secrets. Review every PR and run project-specific tests before merging.
