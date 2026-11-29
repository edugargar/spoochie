// Bun embeds a file imported `with { type: "file" }` and the import gives its path:
// the real one from source, a $bunfs one inside the compiled binary.
declare module "*.png" {
  const path: string;
  export default path;
}
