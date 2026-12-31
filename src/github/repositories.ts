// GITHUB_REPOSITORIES lists the only repositories that the factory works on,
// as "owner/name" separated by spaces. The app can be installed on others.
export function findRepository(env: Env, name: string): string | undefined {
	return env.GITHUB_REPOSITORIES.split(/\s+/).find(
		(repository) => repository !== "" && repository.toLowerCase() === name.toLowerCase(),
	);
}
