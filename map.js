import { Delaunay } from "https://cdn.jsdelivr.net/npm/d3-delaunay@6/+esm";

const map = L.map("map", { preferCanvas: true }).setView([-37.81, 145.7], 10);

L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "© OpenStreetMap contributors"
}).addTo(map);

fetch("points.geojson")
    .then(r => r.json())
    .then(data => {
        const areas = buildVoronoiAreas(data.features);

        L.geoJSON(areas, {
            interactive: false,
            style: feature => ({
                stroke: false,
                fillColor: feature.properties.color,
                fillOpacity: 0.35,
            }),
        }).addTo(map);

        const layer = L.geoJSON(data, {
            pointToLayer: (feature, latlng) =>
                L.circleMarker(latlng, {
                    radius: 4,
                    fillOpacity: 0.8,
                    color: feature.properties.color,
                    label: feature.properties.label,
                }),

            onEachFeature: (feature, layer) => {
                layer.bindTooltip(feature.properties.label, {
                    permanent: false,
                    direction: "top",
                    offset: [0, -6]
                });
            }
        }).addTo(map);

        map.fitBounds(layer.getBounds(), {
            padding: [20, 20],
        });

        buildLegendFromData(data);
    });

function buildVoronoiAreas(features) {
    const seen = new Set();
    const points = [];

    for (const feature of features) {
        if (feature.geometry?.type !== "Point") continue;

        const [lon, lat] = feature.geometry.coordinates;
        const key = `${lon},${lat}`;
        if (seen.has(key)) continue;
        seen.add(key);

        points.push({
            coords: [lon, lat],
            color: feature.properties.color,
            label: feature.properties.label,
        });
    }

    if (points.length < 3) {
        return { type: "FeatureCollection", features: [] };
    }

    const coords = points.map(p => p.coords);
    const hull = convexHull(coords);
    if (hull.length < 3) {
        return { type: "FeatureCollection", features: [] };
    }
    if (polygonArea(hull) < 0) hull.reverse();

    let minLon = Infinity, maxLon = -Infinity;
    let minLat = Infinity, maxLat = -Infinity;
    for (const [lon, lat] of coords) {
        minLon = Math.min(minLon, lon);
        maxLon = Math.max(maxLon, lon);
        minLat = Math.min(minLat, lat);
        maxLat = Math.max(maxLat, lat);
    }

    const pad = 0.01;
    const delaunay = Delaunay.from(coords);
    const voronoi = delaunay.voronoi([
        minLon - pad,
        minLat - pad,
        maxLon + pad,
        maxLat + pad,
    ]);

    const areaFeatures = [];

    for (let i = 0; i < points.length; i++) {
        const cell = voronoi.cellPolygon(i);
        if (!cell || cell.length < 4) continue;

        const clipped = clipPolygon(cell.slice(0, -1), hull);
        const ring = dedupeRing(clipped);
        if (ring.length < 3 || Math.abs(polygonArea(ring)) < 1e-12) continue;

        ring.push(ring[0]);
        areaFeatures.push({
            type: "Feature",
            geometry: { type: "Polygon", coordinates: [ring] },
            properties: {
                color: points[i].color,
                label: points[i].label,
            },
        });
    }

    return { type: "FeatureCollection", features: areaFeatures };
}

function convexHull(points) {
    const pts = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    if (pts.length <= 1) return pts;

    const cross = (o, a, b) =>
        (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

    const lower = [];
    for (const p of pts) {
        while (
            lower.length >= 2 &&
            cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0
        ) {
            lower.pop();
        }
        lower.push(p);
    }

    const upper = [];
    for (let i = pts.length - 1; i >= 0; i--) {
        const p = pts[i];
        while (
            upper.length >= 2 &&
            cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0
        ) {
            upper.pop();
        }
        upper.push(p);
    }

    lower.pop();
    upper.pop();
    return lower.concat(upper);
}

function clipPolygon(subject, clip) {
    let output = subject;

    for (let i = 0; i < clip.length && output.length > 0; i++) {
        const a = clip[i];
        const b = clip[(i + 1) % clip.length];
        const input = output;
        output = [];

        for (let j = 0; j < input.length; j++) {
            const p = input[j];
            const q = input[(j + 1) % input.length];
            const pInside = edgeCross(a, b, p) >= 0;
            const qInside = edgeCross(a, b, q) >= 0;

            if (pInside) output.push(p);

            if (pInside !== qInside) {
                const intersection = lineIntersection(a, b, p, q);
                if (intersection) output.push(intersection);
            }
        }
    }

    return output;
}

function edgeCross(a, b, p) {
    return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
}

function lineIntersection(a, b, p, q) {
    const rX = b[0] - a[0];
    const rY = b[1] - a[1];
    const sX = q[0] - p[0];
    const sY = q[1] - p[1];
    const denom = rX * sY - rY * sX;

    if (Math.abs(denom) < 1e-12) return null;

    const t = ((p[0] - a[0]) * sY - (p[1] - a[1]) * sX) / denom;
    return [a[0] + t * rX, a[1] + t * rY];
}

function dedupeRing(ring) {
    const out = [];

    for (const p of ring) {
        const last = out[out.length - 1];
        if (
            !last ||
            Math.abs(p[0] - last[0]) > 1e-12 ||
            Math.abs(p[1] - last[1]) > 1e-12
        ) {
            out.push(p);
        }
    }

    if (out.length > 1) {
        const first = out[0];
        const last = out[out.length - 1];
        if (
            Math.abs(first[0] - last[0]) <= 1e-12 &&
            Math.abs(first[1] - last[1]) <= 1e-12
        ) {
            out.pop();
        }
    }

    return out;
}

function polygonArea(poly) {
    let area = 0;

    for (let i = 0; i < poly.length; i++) {
        const [x1, y1] = poly[i];
        const [x2, y2] = poly[(i + 1) % poly.length];
        area += x1 * y2 - x2 * y1;
    }

    return area / 2;
}

function buildLegendFromData(data) {
    const mapLegend = new Map();

    const sortedFeatures = data.features
        .sort((a, b) => a.properties.label.localeCompare(b.properties.label));

    sortedFeatures.forEach(f => {
        mapLegend.set(
            f.properties.label,
            f.properties.color,
        );
    });

    const legend = L.control({ position: "bottomright" });

    legend.onAdd = function () {
        const div = L.DomUtil.create("div", "legend");
        div.innerHTML = "<strong>Legend</strong><br>";

        mapLegend.forEach((color, name) => {
            div.innerHTML += `
                <div class="legend-item">
                    <span class="legend-color" style="background:${color}"></span>
                    ${name}
                </div>`;
        });

        return div;
    };

    legend.addTo(map);
}
