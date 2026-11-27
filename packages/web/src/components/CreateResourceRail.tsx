import { Link, useLocation } from "react-router-dom";
import { CREATE_RESOURCES, createResourceHref, type CreateResource } from "../lib/create-resources";

/** The website arranges the same six source destinations horizontally. */
export function CreateResourceRail({ selected }: { selected: CreateResource }) {
  const { search } = useLocation();
  return <nav className="create-resource-rail workspace-glass" aria-label="创作资源">
    {CREATE_RESOURCES.map(({ key, label, icon: Icon, desc }) => <Link key={key} to={createResourceHref(key, search)} aria-current={selected === key ? "page" : undefined}>
      <Icon size={25} /><span><strong>{label}</strong><small>{desc}</small></span>
    </Link>)}
  </nav>;
}
