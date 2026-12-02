export function asksForGame(question: string): boolean {
  const action = /созда(?:й|ть|йте)|сдела(?:й|ть|йте)|напиш(?:и|ите)|написать|сгенерируй|разработай|хочу|build|create|generate|make/iu;
  const genre = /(?:^|[^\p{L}])(?:игру|игрушку|шутер|платформер|аркаду|гонку|гонки|змейку|крестики|раннер|тетрис|game|shooter|platformer)(?!\p{L})/iu;
  if (/как\s+(?:мне\s+)?(?:сделать|создать|написать)/iu.test(question)) return false;
  return action.test(question) && genre.test(question);
}

const drawingSubject = /иконк|картинк|иллюстраци|вектор|логотип|\b(?:icon|image|logo)\b/iu;

const russianAction = /(?:(?:созда|сдела|разработа|сверста)(?:й(?:те)?|ть)|напиши(?:те)?|написать|(?:сгенериру|постро)й(?:те)?|сгенерировать|построить)/.source;
const russianModifier = /(?:для\s+(?:меня|нас)|мне|нам|пожалуйста,?|(?:нов|прост|красив|современн|адаптивн|статическ|динамическ|небольш|персональн|одностраничн|главн|посадочн)(?:ый|ую|ые)|две|три|четыре|несколько)/.source;
const russianArtifact = /(?:(?:веб[ -]?)?(?:сайт|страниц[уы])|лендинг|html)/.source;
const russianSite = new RegExp(
  String.raw`(?<![\p{L}\d_])${russianAction},?\s+(?:${russianModifier}\s+){0,5}${russianArtifact}(?![\p{L}\d_])` +
  String.raw`|^\s*(?:${russianModifier}\s+){0,5}${russianArtifact}(?:\s+с\s+(?:логотипом|иконками|картинками))?\s+${russianAction}(?![\p{L}\d_])`,
  'iu',
);
const englishSite = /\b(?:build|create|generate|make|write)\s+(?:(?:a|an|the|my|our|new|simple|basic|beautiful|modern|responsive|static|dynamic|personal|professional|small|single-page|multi-page|portfolio|project|business|e-commerce|ecommerce)\s+){0,5}(?:web[ -]?page|web[ -]?site|site|landing page|home[ -]?page|html|page(?=\s+(?:for|on)\s+(?:(?:a|the|my|our|new|project|portfolio|business)\s+){0,4}(?:web[ -]?site|site)\b))\b(?!['’]s|\s+(?:svg|icon|logo|image|illustration|drawing|vector)\b)/iu;

function asksForWebsite(question: string): boolean {
  return russianSite.test(question) || englishSite.test(question);
}

export function asksForDrawing(question: string): boolean {
  if (asksForWebsite(question)) return false;
  if (/скрипт|программ|функци|(?:^|[^\p{L}])код(?!\p{L})|\b(?:python|javascript|typescript|script|code|program)\b/iu.test(question)) return false;
  if (/(?:как\s+(?:мне\s+)?(?:нарисовать|сделать|создать|написать|сгенерировать)|\bhow to (?:draw|make|create|generate|write)\b)/iu.test(question)) return false;
  if (/(?:созда|сдела|напиш|сгенер)\p{L}*\s+(?:мне\s+)?(?:код|скрипт|функци\p{L}*|программу)(?!\p{L})|\b(?:write|create|generate|make)\s+(?:(?:a|some)\s+)?(?:code|script|function|program)\b/iu.test(question)) return false;
  if (/(?:^|[^\p{L}])нарисуй(?:те)?(?!\p{L})/iu.test(question)) return true;
  if (/\bwrite\s+(?:an?\s+)?svg\b/iu.test(question)) return true;
  const create = /созда|сдела|напиш|нарисова|сгенер|постро|\b(?:build|create|generate|draw|make)\b/iu;
  return create.test(question) && (drawingSubject.test(question) || /рисун(?:ок|к)|\b(?:svg|illustration|drawing|vector)\b/iu.test(question));
}

export function usesCodeModel(question: string): boolean {
  const coding = /(?:^|[^\p{L}\p{N}_])(?:код(?:а|у|ом|е)?|скрипт\p{L}*|функци\p{L}*|верстк\p{L}*|вёрстк\p{L}*|алгоритм\p{L}*|регулярк\p{L}*|стектрейс|html|css|svg|javascript|typescript|python|sql|jsx?|tsx?|code|debug|refactor|implementation|c#|c\+\+)(?![\p{L}\p{N}_])/iu;
  if (coding.test(question) || /файл|\bfile\b/iu.test(question) || asksForWebsite(question)) return true;
  const create = /созда|сдела|напиш|нарису|сгенер|исправ|реализ|добав|доработ|почин|сверста|постро|build|create|generate|draw|fix|implement|make/iu;
  return create.test(question) && (drawingSubject.test(question) || /игр|игор|крестики|змейк|\bgame\b/iu.test(question));
}

export const gameAssets = 'Для 3D доступен Three.js как обычный script https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js (глобальный THREE), для jQuery https://cdnjs.cloudflare.com/ajax/libs/jquery/3.7.1/jquery.min.js. Картинки можно загружать по HTTPS; для WebGL нужны CORS и запасной материал при ошибке текстуры. Другие библиотеки доступны по версионированным адресам cdnjs.cloudflare.com/ajax/libs/.';

export const fileInstructions = [
  'Если участник просит создать или прислать файл, верни только его полное содержимое между отдельными строками FILE: имя.ext и END_FILE. Для обычного вопроса отвечай текстом.',
  'Для запроса создать игру без явно заданной другой платформы сделай компактную автономную браузерную игру: первая строка GAME: game.html, далее полный HTML с CSS и JavaScript внутри и строка END_FILE. Управление должно работать касаниями. Не используй хранилище и Markdown-ограждения.',
  'Если просят нарисовать иконку, простую картинку или SVG, создай автономный векторный рисунок как FILE: drawing.svg, без скриптов и внешних ресурсов. Если явно запрошена фотография или растровая генерация, объясни, что доступен SVG.',
  'Для других текстовых форматов используй FILE. Для бинарного формата, который не можешь создать, объясни ограничение обычным текстом.',
].join(' ');

export function generatedFile(answer: string, requestedGame = false) {
  const header = /^(GAME|FILE):[ \t]*([^\r\n]+)\r?\n/.exec(answer);
  if (!header) return null;
  const name = header[2].trim();
  const end = /\r?\nEND_FILE\s*$/.exec(answer);
  const closedHtml = /\.html?$/i.test(name) && /<\/html>\s*$/i.test(answer);
  if ((!end && !closedHtml) || !/^[\p{L}\p{N}_-][\p{L}\p{N} ._-]{0,75}\.[a-z\d]{1,10}$/iu.test(name))
    throw Error('Incomplete file');
  const content = answer.slice(header[0].length, end?.index);
  const game = header[1] === 'GAME' || (requestedGame && /\.html?$/i.test(name));
  if (!content.trim() || (game && (!/\.html?$/i.test(name) || !/<\/html>\s*$/i.test(content))))
    throw Error('Incomplete file');
  return { name, content, game };
}
