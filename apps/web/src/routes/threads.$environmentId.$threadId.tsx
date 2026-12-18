import { Navigate, createFileRoute } from "@tanstack/react-router";

// A thread route as copied links write it, served by this server: opens the thread.
export const Route = createFileRoute("/threads/$environmentId/$threadId")({
  component: function ThreadLinkRedirect() {
    const params = Route.useParams();
    return <Navigate to="/$environmentId/$threadId" params={params} search replace />;
  },
});
