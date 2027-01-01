use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, Write};
use std::path::Path;

use anyhow::{Context, Result, bail};
use chrono::NaiveDate;
use reqwest::Client;
use scraper::{Html, Selector};
use serde::{Deserialize, Serialize};

const USER_AGENT: &str = "curl/8.17.0";
const TARGET_CATEGORY: &str = "Hard waste, bundled branches and metals";
const CACHE: &str = "cache.json";

#[tokio::main]
async fn main() -> Result<()> {
    let client = Client::builder().user_agent(USER_AGENT).build()?;
    let cache_path = Path::new(CACHE);

    if !cache_path.exists() {
        save_cache(cache_path, &Cache::default())?;
    }

    let mut cache = load_cache(cache_path)?;

    let addresses = load_or_fetch_addresses(&client, cache_path, &mut cache).await?;

    let mut results = load_or_fetch_dates(&client, cache_path, &addresses, &mut cache)
        .await
        .with_context(|| "getting address dates")?;

    sort_dates(&mut results);

    let mut map_bar = ProgressBar::new("4/4 Map", 1, 0);
    create_visualization(&results).with_context(|| "creating visualization")?;
    map_bar.inc();
    map_bar.finish();

    Ok(())
}

fn create_visualization(results: &[(Address, NaiveDate)]) -> Result<()> {
    use geojson::{Feature, FeatureCollection, GeoJson, Geometry, Value};

    const AVAILABLE_COLORS: &[&str] = &[
        "#ff0000", "#ff8800", "#ffff00", "#44ff00", "#00aa22", "#00cccc", "#0000ff", "#8800ff",
        "#ff00ff",
    ];

    let mut features = Vec::new();
    let mut colors = HashMap::<NaiveDate, String>::new();

    for (address, date) in results {
        let len = colors.len();
        let color: &str = &colors
            .entry(*date)
            .or_insert_with(|| AVAILABLE_COLORS[len].to_string());

        let date_str = date.format("%Y-%m-%d").to_string();

        let properties: [(String, serde_json::Value); _] = [
            ("color".to_string(), color.into()),
            ("label".to_string(), date_str.into()),
        ];

        features.push(Feature {
            geometry: Some(Geometry::new(Value::Point(vec![address.lon, address.lat]))),
            properties: Some(properties.into_iter().collect()),
            ..Default::default()
        });
    }

    let geo = GeoJson::from(FeatureCollection {
        features,
        ..Default::default()
    });

    fs::write("points.geojson", geo.to_string()).with_context(|| "writing geojson file")?;

    Ok(())
}

struct ProgressBar {
    label: &'static str,
    total: usize,
    current: usize,
}

impl ProgressBar {
    fn new(label: &'static str, total: usize, current: usize) -> Self {
        let bar = Self {
            label,
            total,
            current: current.min(total),
        };
        bar.draw();
        bar
    }

    fn inc(&mut self) {
        if self.current < self.total {
            self.current += 1;
        }
        self.draw();
    }

    fn finish(&self) {
        println!();
    }

    fn draw(&self) {
        const BAR_WIDTH: usize = 30;
        const LABEL_WIDTH: usize = 13;

        let filled = if self.total == 0 {
            0
        } else {
            self.current * BAR_WIDTH / self.total
        };
        let bar = format!(
            "{}{}",
            "#".repeat(filled),
            "-".repeat(BAR_WIDTH - filled),
        );
        let count_width = self.total.to_string().len();
        print!(
            "\r{:<LABEL_WIDTH$} [{}] {:>count_width$}/{}",
            self.label, bar, self.current, self.total
        );
        let _ = io::stdout().flush();
    }
}

async fn get_regions(client: &Client) -> Result<Vec<(String, String)>> {
    let mut regions = Vec::new();

    let url = "https://australia-streets.openalfa.com/shire-of-yarra-ranges";
    let base_url = "https://australia-streets.openalfa.com";

    let res = client
        .get(url)
        .send()
        .await
        .with_context(|| "sending request")?;
    if !res.status().is_success() {
        bail!("response status not ok: {}", res.status());
    }
    let text = res.text().await.with_context(|| "reading response text")?;

    let fragment = Html::parse_document(&text);
    let selector = Selector::parse(".columns > ul > li > a").expect("parsing const html selector");

    for element in fragment.select(&selector) {
        let name: String = element.text().collect();
        let href = element
            .attr("href")
            .with_context(|| "missing `href` tag on `<a>`")?;
        regions.push((name, base_url.to_string() + href));
    }

    Ok(regions)
}

async fn get_region_address_searches(
    client: &Client,
    regions: &[(String, String)],
) -> Result<Vec<String>> {
    let mut searches = Vec::new();
    let mut region_bar = ProgressBar::new("1/4 Regions", regions.len(), 0);

    for (name, url) in regions {
        let res = client
            .get(url)
            .send()
            .await
            .with_context(|| "sending request")?;
        if !res.status().is_success() {
            bail!("response status not ok: {}", res.status());
        }
        let text = res.text().await.with_context(|| "reading response text")?;

        let fragment = Html::parse_document(&text);
        let selector = Selector::parse(".street-columns > ul > li > label")
            .expect("parsing const html selector");

        for element in fragment.select(&selector) {
            let label: String = element.text().collect();
            searches.push(format!("{} {}", label, name).to_lowercase());
        }

        region_bar.inc();
    }

    region_bar.finish();
    Ok(searches)
}

async fn fetch_searches(client: &Client) -> Result<Vec<String>> {
    let regions = get_regions(client)
        .await
        .with_context(|| "getting regions")?;

    get_region_address_searches(client, &regions)
        .await
        .with_context(|| "getting region address searches")
}

async fn load_or_fetch_addresses(
    client: &Client,
    cache_path: &Path,
    cache: &mut Cache,
) -> Result<Vec<Address>> {
    if cache.searches.is_empty() {
        cache.searches = fetch_searches(client).await?;
        if !cache.searches.is_empty() {
            save_cache(cache_path, cache)?;
        }
    } else {
        let region_bar = ProgressBar::new("1/4 Regions", 1, 1);
        region_bar.finish();
    }

    fetch_missing_addresses(client, cache_path, cache)
        .await
        .with_context(|| "getting addresses")?;

    let addresses_by_search: HashMap<&str, Option<&Address>> = cache
        .address_results
        .iter()
        .map(|result| (result.search.as_str(), result.address.as_ref()))
        .collect();

    let addresses = cache
        .searches
        .iter()
        .filter_map(|search| {
            addresses_by_search
                .get(search.as_str())
                .and_then(|address| address.cloned())
        })
        .collect();

    Ok(addresses)
}

fn load_cache(path: &Path) -> Result<Cache> {
    if !path.exists() {
        return Ok(Cache::default());
    }

    let text =
        fs::read_to_string(path).with_context(|| format!("reading cache `{}`", path.display()))?;
    let cache: Cache = serde_json::from_str(&text)
        .with_context(|| format!("parsing cache `{}`", path.display()))?;

    Ok(cache)
}

fn save_cache(path: &Path, cache: &Cache) -> Result<()> {
    let json = serde_json::to_string_pretty(cache)
        .with_context(|| format!("serializing cache `{}`", path.display()))?;
    write_atomic(path, &json).with_context(|| format!("writing cache `{}`", path.display()))
}

fn write_atomic(path: &Path, contents: &str) -> Result<()> {
    let tmp_path = path.with_extension("json.tmp");
    fs::write(&tmp_path, contents).with_context(|| "writing temporary cache file")?;
    fs::rename(&tmp_path, path).with_context(|| "renaming temporary cache file")?;
    Ok(())
}

async fn fetch_missing_addresses(
    client: &Client,
    cache_path: &Path,
    cache: &mut Cache,
) -> Result<()> {
    let completed: HashSet<String> = cache
        .address_results
        .iter()
        .map(|result| result.search.clone())
        .collect();

    let pending: Vec<String> = cache
        .searches
        .iter()
        .filter(|search| !completed.contains(*search))
        .cloned()
        .collect();

    let mut address_bar = ProgressBar::new(
        "2/4 Addresses",
        cache.searches.len(),
        cache.searches.len() - pending.len(),
    );

    for search in &pending {
        let address = get_address_id(client, search)
            .await
            .with_context(|| "getting address id")?;

        cache.address_results.push(AddressResult {
            search: search.clone(),
            address,
        });

        // Persist after every fetch so an interrupted run can resume where it
        // left off, and failed lookups are not retried.
        save_cache(cache_path, cache)?;
        address_bar.inc();
    }

    address_bar.finish();
    Ok(())
}

async fn load_or_fetch_dates(
    client: &Client,
    cache_path: &Path,
    addresses: &[Address],
    cache: &mut Cache,
) -> Result<Vec<(Address, NaiveDate)>> {
    let unique_address_ids: HashSet<&str> =
        addresses.iter().map(|address| address.id.as_str()).collect();

    let completed: HashSet<String> = cache
        .date_results
        .iter()
        .map(|result| result.address_id.clone())
        .collect();

    let mut seen = HashSet::new();
    let pending: Vec<&Address> = addresses
        .iter()
        .filter(|address| {
            !completed.contains(&address.id) && seen.insert(address.id.as_str())
        })
        .collect();

    let mut date_bar = ProgressBar::new(
        "3/4 Dates",
        unique_address_ids.len(),
        unique_address_ids.len() - pending.len(),
    );

    for address in &pending {
        let date = get_pickup_date(client, &address.id)
            .await
            .with_context(|| "getting pickup date")?;

        cache.date_results.push(DateResult {
            address_id: address.id.clone(),
            date,
        });

        save_cache(cache_path, cache)?;
        date_bar.inc();
    }

    date_bar.finish();

    let dates_by_id: HashMap<&str, Option<NaiveDate>> = cache
        .date_results
        .iter()
        .map(|result| (result.address_id.as_str(), result.date))
        .collect();

    let results = addresses
        .iter()
        .filter_map(|address| {
            let date = dates_by_id.get(address.id.as_str()).cloned().flatten()?;
            Some((address.clone(), date))
        })
        .collect();

    Ok(results)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Address {
    id: String,
    line: String,
    lat: f64,
    lon: f64,
}

#[derive(Debug, Serialize, Deserialize)]
struct AddressResult {
    search: String,
    /// `None` means the search returned no matching address.
    address: Option<Address>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Cache {
    #[serde(default)]
    searches: Vec<String>,
    #[serde(default)]
    address_results: Vec<AddressResult>,
    #[serde(default)]
    date_results: Vec<DateResult>,
}

#[derive(Debug, Serialize, Deserialize)]
struct DateResult {
    address_id: String,
    /// `None` means no pickup date was available for this address.
    date: Option<NaiveDate>,
}

fn sort_dates(results: &mut Vec<(Address, NaiveDate)>) {
    results.sort_by_key(|(_, date)| *date);
}

async fn get_address_id(client: &Client, search: &str) -> Result<Option<Address>> {
    let url = "https://www.yarraranges.vic.gov.au/api/v1/myarea/search?keywords=".to_string()
        + &search.replace(" ", "%20");

    let res = client
        .get(url)
        .send()
        .await
        .with_context(|| "sending request")?;
    if !res.status().is_success() {
        bail!("response status not ok: {}", res.status());
    }
    let text = res.text().await.with_context(|| "reading response text")?;

    let json: serde_json::Value =
        serde_json::from_str(&text).with_context(|| "parsing response json")?;
    let Some(data) = json
        .get("Items")
        .with_context(|| "missing json key `Items`")?
        .get(0)
    else {
        // Address didn't match
        return Ok(None);
    };

    let id = data
        .get("Id")
        .with_context(|| "missing json key `Id`")?
        .as_str()
        .with_context(|| "invalid json type for value of key `Id`")?
        .to_string();
    let line = data
        .get("AddressSingleLine")
        .with_context(|| "missing json key `AddressSingleLine`")?
        .as_str()
        .with_context(|| "invalid json type for value of key `AddressSingleLine`")?
        .to_string();

    let lat_lon = data
        .get("LatLon")
        .with_context(|| "missing json key `LatLon`")?
        .as_array()
        .with_context(|| "invalid json type for value of key `LatLon`")?;
    let lat = lat_lon
        .get(0)
        .with_context(|| "missing json item in value of key `LatLon`")?
        .as_f64()
        .with_context(|| "invalid json type for value of key `LatLon`")?;
    let lon = lat_lon
        .get(1)
        .with_context(|| "missing json item in value of key `LatLon`")?
        .as_f64()
        .with_context(|| "invalid json type for value of key `LatLon`")?;

    Ok(Some(Address { id, line, lat, lon }))
}

async fn get_pickup_date(client: &Client, id: &str) -> Result<Option<NaiveDate>> {
    let url = "https://www.yarraranges.vic.gov.au/ocapi/Public/myarea/wasteservices?ocsvclang=en-AU&pageLink=/Our-services/Waste/Find-your-waste-collection-and-burning-off-dates&geolocationid="
           .to_string() + &id;

    let res = client
        .get(url)
        .send()
        .await
        .with_context(|| "sending request")?;
    if !res.status().is_success() {
        bail!("response status not ok: {}", res.status());
    }
    let text = res.text().await.with_context(|| "reading response text")?;

    let json: serde_json::Value =
        serde_json::from_str(&text).with_context(|| "parsing response json")?;
    let content = json.get("responseContent").unwrap().as_str().unwrap();

    find_date_in_content(&content)
}

fn find_date_in_content(content: &str) -> Result<Option<NaiveDate>> {
    let fragment = Html::parse_document(content);
    let selector = Selector::parse("article").unwrap();

    for element in fragment.select(&selector) {
        let selector = Selector::parse("h3").unwrap();
        let header = element.select(&selector).next().unwrap();
        let header_text: String = header.text().collect();

        if header_text != TARGET_CATEGORY {
            continue;
        }

        let selector = Selector::parse(".next-service").unwrap();
        let body = element.select(&selector).next().unwrap();
        let body_text: String = body.text().collect();
        let body_trimmed = body_text.trim();

        if let Some(date) = parse_pickup_date(body_trimmed) {
            return Ok(Some(date));
        }

        match body_trimmed {
            "Not available at this address" | "No service at this address" => (),
            _ => {
                bail!("unexpected body for pickup date: {}", body_trimmed);
            }
        }

        return Ok(None);
    }

    Ok(None)
}

fn parse_pickup_date(string: &str) -> Option<NaiveDate> {
    let formats = ["%d %B %Y", "%a %d/%m/%Y", "%d/%m/%Y"];
    for format in formats {
        if let Ok(date) = NaiveDate::parse_from_str(string, format) {
            return Some(date);
        }
    }
    None
}
