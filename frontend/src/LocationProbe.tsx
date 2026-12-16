import { useLocation } from 'react-router'

/** Test helper: exposes the router location so tests can assert on the URL. */
export default function LocationProbe() {
  const location = useLocation()
  return <output data-testid="location">{location.pathname + location.search}</output>
}
