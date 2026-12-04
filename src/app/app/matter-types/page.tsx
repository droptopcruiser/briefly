import { redirect } from "next/navigation";

/** "Matter types" is the old name for the rubric books — send it to /app/rubrics. */
export default function MatterTypesRedirect() {
  redirect("/app/rubrics");
}
