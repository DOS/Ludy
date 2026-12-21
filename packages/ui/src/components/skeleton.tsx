import { cn } from "cn"

// A placeholder shaped like the content that is loading (DESIGN.md §5.3, #1379, #9202). It shimmers on the compositor
// unless the reader asked for reduced motion or forced colors, and says nothing to screen readers: the region around it
// carries aria-busy and the words.
function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="skeleton" aria-hidden="true" className={cn("rounded-md bg-muted motion-safe:ludy-skeleton-shimmer motion-reduce:animate-none", className)} {...props} />
}

export { Skeleton }
