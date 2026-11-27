// ClimaView Hash: busca de cidade, previsão atual, por hora e de 7 dias, última consulta
// salva quando a API falha, tema, favoritas e alertas (Fases 0 a 6 do plan.md).

const GEOCODING_URL = "https://geocoding-api.open-meteo.com/v1/search";
const FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
// Prefixo com o nome do app para não colidir com outros dados no mesmo domínio
const STORAGE_KEY = "climaview-hash:last-forecast";
const THEME_KEY = "climaview-hash:theme";
const FAVORITES_KEY = "climaview-hash:favorites";
const ALERTS_KEY = "climaview-hash:alert-settings";
// Chuva avisa a partir de 70% por padrão (proposta do plano); temperatura só avisa se o usuário definir a faixa
const DEFAULT_ALERT_SETTINGS = { rainThreshold: 70, minTemp: null, maxTemp: null };
// 10 s: a API costuma responder em menos de 1 s, então isso só dispara quando a conexão travou
const REQUEST_TIMEOUT_MS = 10000;
const MAX_RESULTS = 10;
const MAX_SUGGESTIONS = 5;

// Referências aos elementos da página, buscadas uma vez para não repetir consultas ao DOM
const form = document.getElementById("search-form");
const input = document.getElementById("city-input");
const button = document.getElementById("search-button");
const statusEl = document.getElementById("status");
const resultsEl = document.getElementById("results");
const selectedEl = document.getElementById("selected-city");
const forecastEl = document.getElementById("forecast");
const currentTempEl = document.getElementById("current-temp");
const currentConditionEl = document.getElementById("current-condition");
const currentRangeEl = document.getElementById("current-range");
const hourlyListEl = document.getElementById("hourly-list");
const dailyListEl = document.getElementById("daily-list");
const themeToggleEl = document.getElementById("theme-toggle");
const cityHeaderEl = document.getElementById("city-header");
const favoriteToggleEl = document.getElementById("favorite-toggle");
const favoritesEl = document.getElementById("favorites");
const favoritesListEl = document.getElementById("favorites-list");
const favoritesNoticeEl = document.getElementById("favorites-notice");
const alertsListEl = document.getElementById("alerts-list");
const alertsEmptyEl = document.getElementById("alerts-empty");
const alertsFormEl = document.getElementById("alerts-form");
const alertsFormNoticeEl = document.getElementById("alerts-form-notice");
const alertRainEl = document.getElementById("alert-rain");
const alertMinTempEl = document.getElementById("alert-min-temp");
const alertMaxTempEl = document.getElementById("alert-max-temp");
const staleNoticeEl = document.getElementById("stale-notice");
const lastUpdateEl = document.getElementById("last-update");
const metricEls = {
  feelsLike: document.getElementById("metric-feels-like"),
  humidity: document.getElementById("metric-humidity"),
  wind: document.getElementById("metric-wind"),
  uv: document.getElementById("metric-uv"),
  rain: document.getElementById("metric-rain"),
  pressure: document.getElementById("metric-pressure"),
  sunrise: document.getElementById("metric-sunrise"),
  sunset: document.getElementById("metric-sunset"),
};

// A API devolve a condição do tempo como um código numérico (padrão WMO).
// Esta tabela traduz o código para texto em português, já que a API não faz essa tradução.
const WEATHER_CODES = {
  0: "Céu limpo",
  1: "Predominantemente limpo",
  2: "Parcialmente nublado",
  3: "Nublado",
  45: "Neblina",
  48: "Neblina com geada",
  51: "Garoa fraca",
  53: "Garoa moderada",
  55: "Garoa intensa",
  56: "Garoa congelante fraca",
  57: "Garoa congelante intensa",
  61: "Chuva fraca",
  63: "Chuva moderada",
  65: "Chuva forte",
  66: "Chuva congelante fraca",
  67: "Chuva congelante forte",
  71: "Neve fraca",
  73: "Neve moderada",
  75: "Neve forte",
  77: "Grãos de neve",
  80: "Pancadas de chuva fracas",
  81: "Pancadas de chuva moderadas",
  82: "Pancadas de chuva violentas",
  85: "Pancadas de neve fracas",
  86: "Pancadas de neve fortes",
  95: "Trovoada",
  96: "Trovoada com granizo fraco",
  99: "Trovoada com granizo forte",
};

// Siglas em português: L (leste) e O (oeste), e não E e W como em inglês
const WIND_DIRECTIONS = ["N", "NE", "L", "SE", "S", "SO", "O", "NO"];

// Cada resposta de previsão recebe um número. Se o usuário escolher outra cidade
// antes da resposta anterior chegar, a resposta antiga é descartada em vez de sobrescrever a tela.
let forecastRequestId = 0;

// Lista de favoritas em memória (espelho do localStorage) e a cidade que está na tela agora.
// Manter a lista em memória faz os favoritos continuarem funcionando na sessão
// mesmo quando o navegador não deixa gravar.
let favorites = loadFavorites();
let currentCity = null;

// Previsão exibida (e se vem do cache) e limites dos alertas. Declarados antes das funções
// que os usam, porque fillAlertForm roda assim que o script é carregado.
let shownForecast = null;
let alertSettings = loadAlertSettings();

// Converte o formato da API (snake_case) para um objeto com nomes claros no nosso código
function toCity(result) {
  return {
    id: result.id,
    name: result.name,
    latitude: result.latitude,
    longitude: result.longitude,
    country: result.country || "",
    admin1: result.admin1 || "",
  };
}

// Rótulo com estado e país, para diferenciar cidades de mesmo nome (ex.: Santa Maria)
function formatCityLabel(city) {
  return [city.name, city.admin1, city.country].filter(Boolean).join(", ");
}

// Busca um JSON com tempo limite. Sem ele, uma conexão que nunca responde (rede móvel ruim)
// deixaria o app preso em "Carregando..." para sempre, sem cair no caminho de falha
// (erro + "Tentar novamente" + consulta salva). O tempo cobre também a leitura do corpo.
// Usamos AbortController com setTimeout, e não AbortSignal.timeout, que navegadores mais antigos não têm.
async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`Falha na requisição (HTTP ${response.status})`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

// Chama a API de geocodificação. Lança erro em falha de rede, HTTP não-OK ou tempo esgotado,
// para que quem chamou possa mostrar a mensagem de erro certa.
async function searchCities(name) {
  const query = name.trim();
  if (!query) return [];

  const url = new URL(GEOCODING_URL);
  url.searchParams.set("name", query);
  url.searchParams.set("count", String(MAX_RESULTS));
  url.searchParams.set("language", "pt");
  url.searchParams.set("format", "json");

  const data = await fetchJson(url);
  // A API omite o campo "results" quando não encontra nada, então usamos um valor padrão
  return (data.results || []).map(toCity);
}

// A API não faz busca aproximada. Como aproximação, tentamos prefixos cada vez menores
// do nome digitado (ex.: "Sao Paolo" -> "Sao Paol", "Sao Pao"...) e paramos no primeiro que tiver resultado.
async function suggestCities(name) {
  const query = name.trim();
  const MIN_PREFIX_LENGTH = 3;
  // Teto de chamadas: sem ele, um texto longo sem resultado faria dezenas de requisições
  // seguidas (uma por letra cortada), deixando a busca lenta e gastando o limite diário da API.
  // Erros de digitação costumam estar no fim do nome, então poucos cortes bastam.
  const MAX_ATTEMPTS = 6;
  const shortest = Math.max(MIN_PREFIX_LENGTH, query.length - MAX_ATTEMPTS);

  for (let length = query.length - 1; length >= shortest; length--) {
    const results = await searchCities(query.slice(0, length));
    if (results.length > 0) return results.slice(0, MAX_SUGGESTIONS);
  }
  return [];
}

// Mostra uma mensagem de status. Usamos textContent (e não innerHTML) porque o texto
// vem do usuário e não pode ser interpretado como HTML.
function showStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.classList.toggle("error", isError);
}

function clearResults() {
  resultsEl.replaceChildren();
}

// Cria uma lista de botões, um por cidade. Ao clicar, a cidade é escolhida.
function renderCityList(cities) {
  const list = document.createElement("ul");
  for (const city of cities) {
    const item = document.createElement("li");
    const cityButton = document.createElement("button");
    cityButton.type = "button";
    cityButton.textContent = formatCityLabel(city);
    cityButton.addEventListener("click", () => chooseCity(city));
    item.appendChild(cityButton);
    list.appendChild(item);
  }
  resultsEl.replaceChildren(list);
}

// Recebe a ação a repetir (em vez de um texto de busca), para servir tanto à busca de cidade
// quanto ao carregamento da previsão.
function renderRetry(retryAction) {
  const retry = document.createElement("button");
  retry.type = "button";
  retry.textContent = "Tentar novamente";
  retry.addEventListener("click", retryAction);
  resultsEl.replaceChildren(retry);
}

function chooseCity(city) {
  clearResults();
  showStatus("");
  loadForecast(city);
}

// A API às vezes devolve null num campo (ex.: índice UV em Svalbard). Mostramos "—" em vez de
// "0", que seria um dado falso, ou de deixar o erro derrubar a previsão inteira.
const MISSING = "—";

function isNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

// Arredonda para inteiro: casas decimais de temperatura passam falsa precisão ao usuário comum
function formatNumber(value, unit = "") {
  return isNumber(value) ? `${Math.round(value)}${unit}` : MISSING;
}

function formatWind(speed, degrees) {
  if (!isNumber(speed)) return MISSING;
  if (!isNumber(degrees)) return formatNumber(speed, " km/h");
  // A rosa dos ventos tem 8 pontos a cada 45 graus; dividir e arredondar escolhe o mais próximo.
  // O "% 8" faz 360 graus voltar para o Norte (índice 0).
  const index = Math.round(degrees / 45) % 8;
  return `${formatNumber(speed, " km/h")} ${WIND_DIRECTIONS[index]}`;
}

// A API devolve horas como "2026-11-26T17:30", já no fuso da cidade. Cortamos o texto
// em vez de usar Date, porque Date reinterpretaria a hora no fuso do navegador.
// Perto dos polos não há nascer ou pôr do sol em certas épocas, e o campo pode vir vazio.
function formatTime(isoString) {
  return typeof isoString === "string" ? isoString.slice(11, 16) : MISSING;
}

// Busca os dados atuais, por hora e dos próximos 7 dias numa só chamada. Não enviamos parâmetros de unidade porque o padrão
// da API (°C, km/h, hPa) já é o que o PRD exige. timezone=auto devolve horas no fuso da cidade.
async function fetchForecast(city) {
  const url = new URL(FORECAST_URL);
  url.searchParams.set("latitude", String(city.latitude));
  url.searchParams.set("longitude", String(city.longitude));
  url.searchParams.set(
    "current",
    [
      "temperature_2m",
      "apparent_temperature",
      "relative_humidity_2m",
      "weather_code",
      "wind_speed_10m",
      "wind_direction_10m",
      "pressure_msl",
      "uv_index",
      "precipitation_probability",
    ].join(",")
  );
  url.searchParams.set("hourly", "temperature_2m,weather_code,precipitation_probability");
  url.searchParams.set(
    "daily",
    "weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset"
  );
  url.searchParams.set("timezone", "auto");
  // 7 dias cobrem tanto a lista diária quanto as 24 horas a partir da hora atual
  url.searchParams.set("forecast_days", "7");

  return fetchJson(url);
}

function renderCurrent(data) {
  const current = data.current;
  const daily = data.daily;

  currentTempEl.textContent = formatNumber(current.temperature_2m, "°C");
  currentConditionEl.textContent = WEATHER_CODES[current.weather_code] || "Condição indisponível";
  currentRangeEl.textContent = `Máx ${formatNumber(daily.temperature_2m_max[0], "°C")} · Mín ${formatNumber(daily.temperature_2m_min[0], "°C")}`;

  // current.time é a hora (no fuso da cidade) a que os dados se referem, então serve de "última atualização"
  lastUpdateEl.textContent = `Atualizado em ${formatDateTime(current.time)} (hora local da cidade)`;

  metricEls.feelsLike.textContent = formatNumber(current.apparent_temperature, "°C");
  metricEls.humidity.textContent = formatNumber(current.relative_humidity_2m, "%");
  metricEls.wind.textContent = formatWind(current.wind_speed_10m, current.wind_direction_10m);
  // O índice UV tem uma casa decimal porque a escala é curta (0 a ~11) e arredondar esconde diferenças
  metricEls.uv.textContent = isNumber(current.uv_index) ? current.uv_index.toFixed(1) : MISSING;
  metricEls.rain.textContent = formatNumber(current.precipitation_probability, "%");
  metricEls.pressure.textContent = formatNumber(current.pressure_msl, " hPa");
  metricEls.sunrise.textContent = formatTime(daily.sunrise[0]);
  metricEls.sunset.textContent = formatTime(daily.sunset[0]);
}

// Monta um <li> com uma <span> por campo. Usamos textContent (e não innerHTML)
// por consistência com o resto do código: nada vindo de fora é interpretado como HTML.
function createListItem(className, fields) {
  const item = document.createElement("li");
  item.className = className;
  for (const [fieldClass, text] of fields) {
    const span = document.createElement("span");
    span.className = fieldClass;
    span.textContent = text;
    item.appendChild(span);
  }
  return item;
}

// As 24 horas começam na hora atual da CIDADE (current.time), e não na hora do computador
// do usuário. A lista horária da API começa à meia-noite do dia 1, então precisamos achar a posição.
function getHourlyStart(data) {
  const currentHour = data.current.time.slice(0, 13) + ":00";
  const found = data.hourly.time.indexOf(currentHour);
  // Se por algum motivo a hora não for encontrada, começamos do início em vez de quebrar a tela
  return found === -1 ? 0 : found;
}

function renderHourly(data, isStale = false) {
  const hourly = data.hourly;
  const start = getHourlyStart(data);
  // "Agora" só é verdade com dados frescos. Numa consulta salva, a primeira hora é a daquele
  // momento antigo, então mostramos data e hora reais para não induzir o usuário ao erro.
  const firstLabel = isStale ? formatShortDateTime(hourly.time[start]) : "Agora";

  const items = [];
  for (let i = start; i < start + 24 && i < hourly.time.length; i++) {
    items.push(
      createListItem("hourly-item", [
        ["time", i === start ? firstLabel : formatTime(hourly.time[i])],
        ["condition", WEATHER_CODES[hourly.weather_code[i]] || "Indisponível"],
        ["temp", formatNumber(hourly.temperature_2m[i], "°C")],
        ["rain", `Chuva ${formatNumber(hourly.precipitation_probability[i], "%")}`],
      ])
    );
  }
  hourlyListEl.replaceChildren(...items);
}

// A API devolve datas como "2026-11-26". Interpretar como UTC e formatar em UTC evita que o
// fuso do navegador desloque o dia (por exemplo, mostrar o dia anterior em fusos negativos).
function formatDayLabel(dateString, index) {
  if (index === 0) return "Hoje";
  return new Date(`${dateString}T00:00:00Z`).toLocaleDateString("pt-BR", {
    weekday: "short",
    day: "2-digit",
    month: "2-digit",
    timeZone: "UTC",
  });
}

function renderDaily(data) {
  const daily = data.daily;

  const items = daily.time.map((date, i) =>
    createListItem("daily-item", [
      ["day", formatDayLabel(date, i)],
      ["condition", WEATHER_CODES[daily.weather_code[i]] || "Indisponível"],
      [
        "range",
        `${formatNumber(daily.temperature_2m_min[i], "°")} / ${formatNumber(daily.temperature_2m_max[i], "°")}`,
      ],
    ])
  );
  dailyListEl.replaceChildren(...items);
}

// Só mostra a seção depois que todas as partes foram preenchidas, para o usuário
// não ver a previsão pela metade
function renderForecast(data, isStale = false) {
  renderCurrent(data);
  renderHourly(data, isStale);
  renderDaily(data);
  // Guardados para reavaliar os alertas quando o usuário mudar os limites
  shownForecast = { data, isStale };
  renderAlerts();
  forecastEl.hidden = false;
}

// ---- Alertas de chuva e temperatura ----
// Valem só com a página aberta (PRD). Avaliam as mesmas 24 horas mostradas na lista horária.

// Aceita número finito dentro do intervalo; qualquer outra coisa vira null (alerta desligado)
function toLimit(value, min, max) {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max
    ? value
    : null;
}

function loadAlertSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(ALERTS_KEY));
    if (!saved || typeof saved !== "object") return { ...DEFAULT_ALERT_SETTINGS };
    return {
      rainThreshold: toLimit(saved.rainThreshold, 0, 100),
      minTemp: toLimit(saved.minTemp, -90, 60),
      maxTemp: toLimit(saved.maxTemp, -90, 60),
    };
  } catch (error) {
    // Storage bloqueado ou JSON corrompido: volta ao padrão
    return { ...DEFAULT_ALERT_SETTINGS };
  }
}

function saveAlertSettings(settings) {
  try {
    localStorage.setItem(ALERTS_KEY, JSON.stringify(settings));
    return true;
  } catch (error) {
    return false;
  }
}

// "2026-11-27T03:00" -> "27/11 às 03:00" (cortando o texto, pelo mesmo motivo do formatTime)
function formatShortDateTime(isoString) {
  return `${isoString.slice(8, 10)}/${isoString.slice(5, 7)} às ${formatTime(isoString)}`;
}

// Devolve a lista de textos de alerta para as próximas 24 horas
function evaluateAlerts(data, settings) {
  const hourly = data.hourly;
  const start = getHourlyStart(data);
  const end = Math.min(start + 24, hourly.time.length);
  const messages = [];

  // Acha o índice do maior (ou menor) valor numérico; ignora nulos que a API pode devolver
  const extremeIndex = (values, isBetter) => {
    let best = -1;
    for (let i = start; i < end; i++) {
      if (typeof values[i] !== "number") continue;
      if (best === -1 || isBetter(values[i], values[best])) best = i;
    }
    return best;
  };

  if (settings.rainThreshold !== null) {
    const i = extremeIndex(hourly.precipitation_probability, (a, b) => a > b);
    if (i !== -1 && hourly.precipitation_probability[i] > settings.rainThreshold) {
      messages.push(
        `Chuva: chance de até ${formatNumber(hourly.precipitation_probability[i])}% ` +
          `(${formatShortDateTime(hourly.time[i])}), acima do seu limite de ${settings.rainThreshold}%.`
      );
    }
  }
  if (settings.maxTemp !== null) {
    const i = extremeIndex(hourly.temperature_2m, (a, b) => a > b);
    if (i !== -1 && hourly.temperature_2m[i] > settings.maxTemp) {
      messages.push(
        `Calor: temperatura de até ${formatNumber(hourly.temperature_2m[i])}°C ` +
          `(${formatShortDateTime(hourly.time[i])}), acima do seu limite de ${settings.maxTemp}°C.`
      );
    }
  }
  if (settings.minTemp !== null) {
    const i = extremeIndex(hourly.temperature_2m, (a, b) => a < b);
    if (i !== -1 && hourly.temperature_2m[i] < settings.minTemp) {
      messages.push(
        `Frio: temperatura de até ${formatNumber(hourly.temperature_2m[i])}°C ` +
          `(${formatShortDateTime(hourly.time[i])}), abaixo do seu limite de ${settings.minTemp}°C.`
      );
    }
  }
  return messages;
}

function renderAlerts() {
  if (!shownForecast) return;
  const messages = evaluateAlerts(shownForecast.data, alertSettings);
  // Com dados salvos o alerta pode não valer mais; o usuário precisa saber disso
  const prefix = shownForecast.isStale ? "Dados desatualizados. " : "";

  const items = messages.map((message) => {
    const item = document.createElement("li");
    item.className = "notice";
    item.textContent = prefix + message;
    return item;
  });
  alertsListEl.replaceChildren(...items);
  alertsEmptyEl.textContent = messages.length === 0 ? "Nenhum alerta para as próximas 24 horas." : "";
}

// Campo vazio desliga o alerta (null); texto inválido ou fora do intervalo devolve undefined.
// Num <input type="number">, texto que o navegador não entende (ex.: "abc", "25,5,1") chega
// como value vazio. Sem checar badInput, isso desligaria o alerta em silêncio.
function parseLimitField(inputEl, min, max) {
  if (inputEl.validity && inputEl.validity.badInput) return undefined;
  const text = inputEl.value.trim();
  if (text === "") return null;
  const number = Number(text);
  return Number.isFinite(number) && number >= min && number <= max ? number : undefined;
}

function fillAlertForm() {
  const toText = (value) => (value === null ? "" : String(value));
  alertRainEl.value = toText(alertSettings.rainThreshold);
  alertMinTempEl.value = toText(alertSettings.minTemp);
  alertMaxTempEl.value = toText(alertSettings.maxTemp);
}

alertsFormEl.addEventListener("submit", (event) => {
  event.preventDefault();
  const rain = parseLimitField(alertRainEl, 0, 100);
  const minTemp = parseLimitField(alertMinTempEl, -90, 60);
  const maxTemp = parseLimitField(alertMaxTempEl, -90, 60);

  let error = "";
  if (rain === undefined) error = "A chance de chuva deve ser um número de 0 a 100.";
  else if (minTemp === undefined || maxTemp === undefined) error = "As temperaturas devem ser números de -90 a 60.";
  else if (minTemp !== null && maxTemp !== null && minTemp > maxTemp) error = "A temperatura mínima não pode ser maior que a máxima.";

  if (error) {
    alertsFormNoticeEl.textContent = error;
    alertsFormNoticeEl.hidden = false;
    return;
  }

  alertSettings = { rainThreshold: rain, minTemp, maxTemp };
  const saved = saveAlertSettings(alertSettings);
  alertsFormNoticeEl.textContent = saved
    ? ""
    : "Não foi possível salvar os limites neste navegador. Eles valem só até você fechar a página.";
  alertsFormNoticeEl.hidden = saved;
  renderAlerts();
});

fillAlertForm();

// Formata "2026-11-26T17:45" como "26/11/2026 às 17:45" cortando o texto, e não com Date,
// pelo mesmo motivo do formatTime: Date reinterpretaria a hora no fuso do navegador.
function formatDateTime(isoString) {
  const [date, time] = isoString.split("T");
  const [year, month, day] = date.split("-");
  return `${day}/${month}/${year} às ${time.slice(0, 5)}`;
}

// O localStorage pode falhar de várias formas: armazenamento cheio, bloqueado pelo navegador
// (modo privado, política de cookies) ou valor corrompido. Em todos os casos o app deve seguir
// funcionando só sem o cache, então os erros abaixo são engolidos de propósito.

function saveLastForecast(city, data) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ city, data }));
  } catch (error) {
    // Sem cache nesta consulta; a previsão já está na tela e isso não é um erro para o usuário
  }
}

function clearLastForecast() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch (error) {
    // Nada a fazer: se nem remover funciona, o armazenamento está indisponível
  }
}

// Confere só o que o código de exibição vai ler primeiro. Dados mais corrompidos
// que isso são pegos pelo try/catch de showSavedForecast.
function isValidSavedForecast(saved) {
  return Boolean(
    saved &&
      saved.city &&
      typeof saved.city.name === "string" &&
      saved.data &&
      saved.data.current &&
      saved.data.hourly &&
      Array.isArray(saved.data.hourly.time) &&
      saved.data.daily &&
      Array.isArray(saved.data.daily.time)
  );
}

function readLastForecast() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw);
    if (isValidSavedForecast(saved)) return saved;
    // Formato inesperado: descartamos para não tropeçar nele de novo
    clearLastForecast();
  } catch (error) {
    // JSON inválido ou armazenamento bloqueado: tratamos como "não há consulta salva"
    clearLastForecast();
  }
  return null;
}

// Mostra a última consulta salva, se houver, avisando que pode estar desatualizada.
// O nome da cidade passa a ser o da consulta salva, que pode ser outra cidade: assim
// o usuário nunca vê dados de uma cidade com o nome de outra.
function showSavedForecast() {
  const saved = readLastForecast();
  if (!saved) return;

  try {
    renderForecast(saved.data, true);
  } catch (error) {
    // Dados salvos que não dá para exibir: descarta e fica só com a mensagem de erro
    forecastEl.hidden = true;
    clearLastForecast();
    return;
  }

  // O botão de favoritar também passa a agir sobre a cidade realmente exibida
  setCurrentCity(saved.city);
  staleNoticeEl.textContent =
    `Sem conexão com o serviço de previsão. Mostrando a última consulta salva ` +
    `(${formatCityLabel(saved.city)}). Os dados podem estar desatualizados.`;
  staleNoticeEl.hidden = false;
}

async function loadForecast(city) {
  const requestId = ++forecastRequestId;
  forecastEl.hidden = true;
  staleNoticeEl.hidden = true;
  // Definido aqui (e não só ao escolher a cidade) para que "Tentar novamente" volte
  // ao nome da cidade pedida caso a tela estivesse mostrando uma consulta salva
  setCurrentCity(city);
  showStatus("Carregando previsão...");

  try {
    const data = await fetchForecast(city);
    // Uma escolha mais recente já assumiu a tela: descarta esta resposta
    if (requestId !== forecastRequestId) return;
    showStatus("");
    renderForecast(data);
    saveLastForecast(city, data);
  } catch (error) {
    if (requestId !== forecastRequestId) return;
    showStatus("Não foi possível carregar a previsão agora.", true);
    renderRetry(() => loadForecast(city));
    showSavedForecast();
  }
}

// Fluxo principal da busca: um resultado abre direto, vários viram lista,
// nenhum vira sugestões, e falha vira erro com "tentar novamente".
async function runSearch(name) {
  button.disabled = true;
  clearResults();
  showStatus("Buscando...");
  // Uma busca nova é a intenção mais recente: incrementar o contador descarta a previsão
  // que ainda estiver carregando, para ela não chegar depois e apagar a tela desta busca.
  // E se o usuário abrir uma favorita enquanto a busca roda, loadForecast incrementa
  // de novo; aí o resultado da busca chega atrasado e não pode tomar a tela dele.
  const forecastIdAtStart = ++forecastRequestId;
  const userMovedOn = () => forecastRequestId !== forecastIdAtStart;

  try {
    const cities = await searchCities(name);
    if (userMovedOn()) return;

    if (cities.length === 0) {
      const suggestions = await suggestCities(name);
      if (userMovedOn()) return;
      if (suggestions.length === 0) {
        showStatus(`Nenhuma cidade encontrada para "${name}".`, true);
      } else {
        showStatus(`Nenhuma cidade encontrada para "${name}". Você quis dizer:`, true);
        renderCityList(suggestions);
      }
    } else if (cities.length === 1) {
      chooseCity(cities[0]);
    } else {
      showStatus("Encontramos mais de uma cidade. Qual você quer?");
      renderCityList(cities);
    }
  } catch (error) {
    if (userMovedOn()) return;
    showStatus("Não foi possível buscar cidades agora.", true);
    renderRetry(() => runSearch(name));
  } finally {
    button.disabled = false;
  }
}

// ---- Cidades favoritas ----
// Guardadas só no navegador (localStorage), sem login. A identidade de uma cidade é o `id`
// da geocodificação: o nome não serve, porque "Santa Maria" existe em vários lugares.

// Guardamos só o que precisamos para recarregar a previsão, sem depender do formato da API
function toStoredCity(city) {
  return {
    id: city.id,
    name: city.name,
    latitude: city.latitude,
    longitude: city.longitude,
    country: city.country || "",
    admin1: city.admin1 || "",
  };
}

function isValidFavorite(item) {
  return Boolean(
    item &&
      typeof item.id === "number" &&
      typeof item.name === "string" &&
      typeof item.latitude === "number" &&
      typeof item.longitude === "number"
  );
}

// Lê os favoritos do storage descartando o que estiver inválido ou repetido: um valor
// adulterado ou antigo não pode derrubar a tela inicial.
function loadFavorites() {
  try {
    const raw = localStorage.getItem(FAVORITES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    const seenIds = new Set();
    const valid = [];
    for (const item of parsed) {
      if (isValidFavorite(item) && !seenIds.has(item.id)) {
        seenIds.add(item.id);
        valid.push(toStoredCity(item));
      }
    }
    return valid;
  } catch (error) {
    // JSON inválido ou armazenamento bloqueado: começamos sem favoritos.
    // Não apagamos o valor; a próxima gravação válida o sobrescreve.
    return [];
  }
}

// Devolve se conseguiu gravar, para a tela poder avisar o usuário quando não conseguir
function persistFavorites() {
  try {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(favorites));
    return true;
  } catch (error) {
    return false;
  }
}

function isFavorite(city) {
  return favorites.some((favorite) => favorite.id === city.id);
}

// Adiciona se não é favorita e remove se já é. Usar o mesmo caminho para os dois casos
// evita duplicatas por construção: não existe "adicionar" separado de "remover".
function toggleFavorite(city) {
  if (isFavorite(city)) {
    favorites = favorites.filter((favorite) => favorite.id !== city.id);
  } else {
    favorites = [...favorites, toStoredCity(city)];
  }

  const saved = persistFavorites();
  favoritesNoticeEl.textContent = saved
    ? ""
    : "Não foi possível salvar os favoritos neste navegador. Eles valem só até você fechar a página.";
  favoritesNoticeEl.hidden = saved;

  renderFavorites();
  updateFavoriteButton();
}

// Define a cidade exibida e mantém nome e botão de favoritar sempre em sincronia com ela
function setCurrentCity(city) {
  currentCity = city;
  selectedEl.textContent = formatCityLabel(city);
  cityHeaderEl.hidden = false;
  updateFavoriteButton();
}

function updateFavoriteButton() {
  if (!currentCity) return;
  const favorite = isFavorite(currentCity);
  favoriteToggleEl.textContent = favorite ? "★ Favorita" : "☆ Favoritar";
  favoriteToggleEl.setAttribute("aria-pressed", String(favorite));
}

function renderFavorites() {
  favoritesEl.hidden = favorites.length === 0;

  const items = favorites.map((city) => {
    const item = document.createElement("li");
    item.className = "favorite-item";

    // Abre a previsão direto, sem nova busca: já temos as coordenadas guardadas
    const openButton = document.createElement("button");
    openButton.type = "button";
    openButton.className = "favorite-open";
    openButton.textContent = formatCityLabel(city);
    openButton.addEventListener("click", () => chooseCity(city));

    // Vários botões "Remover" iguais não dizem a que cidade se referem para leitores de tela
    const removeButton = document.createElement("button");
    removeButton.type = "button";
    removeButton.className = "favorite-remove";
    removeButton.textContent = "Remover";
    removeButton.setAttribute("aria-label", `Remover ${formatCityLabel(city)} dos favoritos`);
    removeButton.addEventListener("click", () => toggleFavorite(city));

    item.appendChild(openButton);
    item.appendChild(removeButton);
    return item;
  });
  favoritesListEl.replaceChildren(...items);
}

favoriteToggleEl.addEventListener("click", () => {
  if (currentCity) toggleFavorite(currentCity);
});

// ---- Tema claro e escuro ----
// O CSS já abre escuro quando o sistema está no modo escuro (sem flash). Esta parte cuida
// do botão e de lembrar a escolha do usuário.

function getSystemTheme() {
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

// Retorna só valores válidos: qualquer outra coisa gravada no storage é ignorada
function readSavedTheme() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    return saved === "dark" || saved === "light" ? saved : null;
  } catch (error) {
    // Armazenamento bloqueado: o app segue o tema do sistema
    return null;
  }
}

function saveTheme(theme) {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch (error) {
    // Sem armazenamento a escolha vale só até recarregar a página; não é um erro para o usuário
  }
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  // O texto do botão mostra para onde ele vai trocar, e não o tema atual
  themeToggleEl.textContent = theme === "dark" ? "Modo claro" : "Modo escuro";
}

themeToggleEl.addEventListener("click", () => {
  const nextTheme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  applyTheme(nextTheme);
  saveTheme(nextTheme);
});

// Sem escolha salva, o app acompanha o sistema, inclusive se ele mudar com a página aberta
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  if (!readSavedTheme()) applyTheme(getSystemTheme());
});

applyTheme(readSavedTheme() || getSystemTheme());

// Mostra os favoritos guardados já na abertura da página
renderFavorites();

form.addEventListener("submit", (event) => {
  // Impede o recarregamento da página, que é o comportamento padrão de um formulário
  event.preventDefault();
  // Enter no campo também envia o formulário; sem esta trava, apertar Enter durante a busca
  // dispararia outra chamada à API (o botão desabilitado não impede o Enter).
  if (button.disabled) return;
  const name = input.value;
  if (!name.trim()) {
    // Sem aviso, o clique em "Buscar" com o campo vazio pareceria não funcionar
    clearResults();
    showStatus("Digite o nome de uma cidade.", true);
    return;
  }
  runSearch(name);
});

// Foco no campo de busca ao abrir, só com mouse ou trackpad (pointer: fine). No celular,
// o foco abriria o teclado sozinho e cobriria metade da tela antes de o usuário pedir.
if (window.matchMedia("(pointer: fine)").matches) {
  input.focus();
}
