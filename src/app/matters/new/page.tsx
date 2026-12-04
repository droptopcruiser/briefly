import { redirect } from "next/navigation";

/**
 * `/matters/new` isn't a matter — the dynamic `[id]` route would otherwise try to load a
 * matter with id "new" and error. New matters are created from the intake form on /app.
 */
export default function NewMatterRedirect() {
  redirect("/app");
}
