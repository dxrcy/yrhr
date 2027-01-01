import { Delaunay } from "https://cdn.jsdelivr.net/npm/d3-delaunay@6/+esm";

const MAX_DISTANCE_METERS = 2000;
const DISTANCE_OPTIONS = [500, 1000, 2000, 3000, 5000];

const map = L.map("map", { preferCanvas: true }).setView([-37.81, 145.7], 10);

map.createPane("points");
map.getPane("points").style.zIndex = 450;
map.createPane("labels");
map.getPane("labels").style.zIndex = 460;
map.getPane("labels").style.pointerEvents = "none";

L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "© OpenStreetMap contributors"
}).addTo(map);

fetch("points.geojson")
    .then(r => r.json())
    .then(data => {
        let areaLayer = null;
        let labelLayer = null;

        const updateAreas = maxDistance => {
            const { areas, labels } = buildVoronoiAreas(data.features, maxDistance);

            if (areaLayer) {
                areaLayer.remove();
            }
            if (labelLayer) {
                labelLayer.remove();
            }

            areaLayer = L.geoJSON(areas, {
                interactive: false,
                style: feature => ({
                    stroke: false,
                    fillColor: feature.properties.color,
                    fillOpacity: 0.35,
                }),
            }).addTo(map);

            labelLayer = L.layerGroup(labels.map(({ lon, lat, label, color }) =>
                L.marker([lat, lon], {
                    icon: L.divIcon({
                        className: "area-label-marker",
                        html: `<span class="area-label" style="border-color:${color}">${label}</span>`,
                        iconSize: [0, 0],
                    }),
                    interactive: false,
                    keyboard: false,
                    pane: "labels",
                })
            )).addTo(map);
        };

        updateAreas(MAX_DISTANCE_METERS);

        const layer = L.geoJSON(data, {
            pointToLayer: (feature, latlng) =>
                L.circleMarker(latlng, {
                    radius: 4,
                    fillOpacity: 0.8,
                    color: feature.properties.color,
                    label: feature.properties.label,
                    pane: "points",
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
        addDistanceControl(MAX_DISTANCE_METERS, updateAreas);
    });

function buildVoronoiAreas(features, maxDistance) {
    const seen = new Set();
    const points = [];

    for (const feature of features) {
        if (feature.geometry?.type !== "Point") continue;

        const [lon, lat] = feature.geometry.coordinates;
        const key = `${lon},${lat}`;
        if (seen.has(key)) continue;
        seen.add(key);

        points.push({
            lonLat: [lon, lat],
            color: feature.properties.color,
            label: feature.properties.label,
        });
    }

    if (points.length < 3 || maxDistance <= 0) {
        return {
            areas: { type: "FeatureCollection", features: [] },
            labels: [],
        };
    }

    let minLon = Infinity, maxLon = -Infinity;
    let minLat = Infinity, maxLat = -Infinity;
    for (const { lonLat: [lon, lat] } of points) {
        minLon = Math.min(minLon, lon);
        maxLon = Math.max(maxLon, lon);
        minLat = Math.min(minLat, lat);
        maxLat = Math.max(maxLat, lat);
    }

    const lon0 = (minLon + maxLon) / 2;
    const lat0 = (minLat + maxLat) / 2;
    const xScale = 111320 * Math.cos(lat0 * Math.PI / 180);
    const yScale = 111320;
    const project = ([lon, lat]) => [
        (lon - lon0) * xScale,
        (lat - lat0) * yScale,
    ];
    const unproject = ([x, y]) => [
        lon0 + x / xScale,
        lat0 + y / yScale,
    ];

    const coords = points.map(point => project(point.lonLat));
    const hull = convexHull(coords);
    if (hull.length < 3) {
        return {
            areas: { type: "FeatureCollection", features: [] },
            labels: [],
        };
    }
    if (polygonArea(hull) < 0) hull.reverse();

    let minX = Infinity, maxX = -Infinity;
    let minY = Infinity, maxY = -Infinity;
    for (const [x, y] of coords) {
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
    }

    const pad = maxDistance;
    const delaunay = Delaunay.from(coords);
    const voronoi = delaunay.voronoi([
        minX - pad,
        minY - pad,
        maxX + pad,
        maxY + pad,
    ]);

    const parent = new Int32Array(points.length);
    for (let i = 0; i < points.length; i++) parent[i] = i;

    const find = x => {
        while (parent[x] !== x) {
            parent[x] = parent[parent[x]];
            x = parent[x];
        }
        return x;
    };

    const union = (a, b) => {
        a = find(a);
        b = find(b);
        if (a !== b) parent[b] = a;
    };

    const maxNeighborDistanceSq = (2 * maxDistance) ** 2;
    for (let i = 0; i < points.length; i++) {
        for (const j of delaunay.neighbors(i)) {
            if (j <= i || points[i].label !== points[j].label) continue;

            const dx = coords[i][0] - coords[j][0];
            const dy = coords[i][1] - coords[j][1];
            if (dx * dx + dy * dy <= maxNeighborDistanceSq) {
                union(i, j);
            }
        }
    }

    const areaFeatures = [];
    const cellInfo = new Array(points.length).fill(null);

    for (let i = 0; i < points.length; i++) {
        const cell = voronoi.cellPolygon(i);
        if (!cell || cell.length < 4) continue;

        const withinHull = clipPolygon(cell.slice(0, -1), hull);
        if (withinHull.length < 3) continue;

        const disk = circlePolygon(coords[i], maxDistance);
        const clipped = clipPolygon(withinHull, disk);
        const ring = dedupeRing(clipped);
        if (ring.length < 3) continue;

        const centroid = polygonCentroid(ring);
        if (!centroid || centroid.area < 0.01) continue;

        cellInfo[i] = centroid;

        const lonLatRing = ring.map(unproject);
        lonLatRing.push(lonLatRing[0]);

        areaFeatures.push({
            type: "Feature",
            geometry: { type: "Polygon", coordinates: [lonLatRing] },
            properties: {
                color: points[i].color,
                label: points[i].label,
            },
        });
    }

    const components = new Map();

    for (let i = 0; i < points.length; i++) {
        const info = cellInfo[i];
        if (!info) continue;

        const root = find(i);
        let component = components.get(root);
        if (!component) {
            component = {
                area: 0,
                cx: 0,
                cy: 0,
                label: points[i].label,
                color: points[i].color,
            };
            components.set(root, component);
        }

        component.area += info.area;
        component.cx += info.centroid[0] * info.area;
        component.cy += info.centroid[1] * info.area;
    }

    const labels = [];

    for (const component of components.values()) {
        if (component.area <= 0) continue;

        const [lon, lat] = unproject([
            component.cx / component.area,
            component.cy / component.area,
        ]);

        labels.push({
            lon,
            lat,
            label: component.label,
            color: component.color,
        });
    }

    return {
        areas: { type: "FeatureCollection", features: areaFeatures },
        labels,
    };
}

function polygonCentroid(poly) {
    let twiceArea = 0;
    let cx = 0;
    let cy = 0;

    for (let i = 0; i < poly.length; i++) {
        const [x1, y1] = poly[i];
        const [x2, y2] = poly[(i + 1) % poly.length];
        const cross = x1 * y2 - x2 * y1;
        twiceArea += cross;
        cx += (x1 + x2) * cross;
        cy += (y1 + y2) * cross;
    }

    if (Math.abs(twiceArea) < 1e-12) return null;

    return {
        area: Math.abs(twiceArea) / 2,
        centroid: [
            cx / (3 * twiceArea),
            cy / (3 * twiceArea),
        ],
    };
}

function circlePolygon([cx, cy], radius, segments = 48) {
    const ring = [];

    for (let i = 0; i < segments; i++) {
        const angle = (i / segments) * Math.PI * 2;
        ring.push([
            cx + radius * Math.cos(angle),
            cy + radius * Math.sin(angle),
        ]);
    }

    return ring;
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
            Math.abs(p[0] - last[0]) > 1e-9 ||
            Math.abs(p[1] - last[1]) > 1e-9
        ) {
            out.push(p);
        }
    }

    if (out.length > 1) {
        const first = out[0];
        const last = out[out.length - 1];
        if (
            Math.abs(first[0] - last[0]) <= 1e-9 &&
            Math.abs(first[1] - last[1]) <= 1e-9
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

function addDistanceControl(initialDistance, onChange) {
    const control = L.control({ position: "topright" });

    control.onAdd = function () {
        const div = L.DomUtil.create("div", "distance-control");
        const label = L.DomUtil.create("label", "", div);
        label.textContent = "Max distance";

        const select = L.DomUtil.create("select", "", div);
        for (const distance of DISTANCE_OPTIONS) {
            const option = L.DomUtil.create("option", "", select);
            option.value = String(distance);
            option.textContent = distance >= 1000
                ? `${distance / 1000} km`
                : `${distance} m`;
            if (distance === initialDistance) {
                option.selected = true;
            }
        }

        L.DomEvent.disableClickPropagation(div);
        L.DomEvent.on(select, "change", () => {
            onChange(Number(select.value));
        });

        return div;
    };

    control.addTo(map);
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
