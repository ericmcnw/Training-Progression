"use client";

import { useEffect, useRef } from "react";
import maplibregl, { type Map as MapLibreMap } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { DEFAULT_BASE_STYLE_ID, getBaseStyle } from "@/lib/map-styles";
import type { StravaRoutePoint } from "@/lib/strava-data";

const LINE = "rgba(96,165,250,0.95)";
const START = "rgba(74,222,128,0.95)";
const END = "rgba(248,113,113,0.95)";

// Static preview: the log view scrolls, and a draggable map inside it eats the
// swipe on mobile.
export default function StravaRouteMap({ route }: { route: StravaRoutePoint[] }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);

  useEffect(() => {
    if (!containerRef.current || mapRef.current || route.length < 2) return;
    const coords = route.map(([lat, lon]) => [lon, lat] as [number, number]);
    const bounds = coords.reduce((b, c) => b.extend(c), new maplibregl.LngLatBounds(coords[0], coords[0]));

    const map = new maplibregl.Map({
      container: containerRef.current,
      style: getBaseStyle(DEFAULT_BASE_STYLE_ID),
      bounds,
      fitBoundsOptions: { padding: 28, maxZoom: 16 },
      interactive: false,
      attributionControl: { compact: true },
    });

    map.on("load", () => {
      map.addSource("route", {
        type: "geojson",
        data: { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: coords } },
      });
      map.addLayer({
        id: "route-casing",
        type: "line",
        source: "route",
        layout: { "line-join": "round", "line-cap": "round" },
        paint: { "line-color": "rgba(15,23,42,0.85)", "line-width": 6 },
      });
      map.addLayer({
        id: "route-line",
        type: "line",
        source: "route",
        layout: { "line-join": "round", "line-cap": "round" },
        paint: { "line-color": LINE, "line-width": 3 },
      });
      for (const [lngLat, color] of [[coords[0], START], [coords[coords.length - 1], END]] as const) {
        const el = document.createElement("div");
        el.style.cssText = `width:12px;height:12px;border-radius:50%;background:${color};border:2px solid rgba(15,23,42,0.9);`;
        new maplibregl.Marker({ element: el }).setLngLat(lngLat).addTo(map);
      }
    });

    mapRef.current = map;
    return () => {
      map.remove();
      mapRef.current = null;
    };
  }, [route]);

  return <div ref={containerRef} className="climbing-mini-map" aria-label="Route map" role="img" />;
}
