import Phaser from 'phaser';
import {
  activeHitboxes,
  createReplay,
  currentMove,
  finishReplay,
  FixedStepLoop,
  getStage,
  hasBuff,
  hashState,
  hurtbox,
  InputDelay,
  isActiveFrame,
  isCountering,
  isVanished,
  moveFrame,
  NO_INPUT,
  PLAYABLE_CHARACTERS,
  recordInputs,
  replayGame,
  replayInputs,
  replayLength,
  replayMatches,
  STAGES,
  stepGame,
  SUBPX,
  teleportVanishes,
  toPx,
  type Box,
  type BounceEvent,
  type CueName,
  type Fighter,
  type FighterState,
  type GameState,
  type HitEvent,
  type InputMask,
  type KoEvent,
  type ReflectEvent,
  type MoveDef,
  type Replay,
} from '@jogo-luta/sim';
import { music } from '../audio/music';
import { playSfx } from '../audio/sfx';
import { playKoVoice, playVoice } from '../audio/voice';
import { delaysFromSearch } from '../input/delay';
import { InputManager } from '../input/InputManager';
import { Menu, type MenuMask } from '../input/menu';
import { BotPlayers, hasBots, humanInputs, seatNames, type BotSlots } from '../match/bots';
import { newSeed } from '../match/replayFile';
import { createStats, recordEvents, type MatchStats } from '../match/stats';
import { rulesFor } from '../match/teams';
import { startHeartbeat } from '../net/heartbeat';
import { closeOnline, getOnline } from '../net/online';
import { onlineRoute } from '../net/route';
import type { OnlineMatch, OnlineSession } from '../net/session';
import {
  cameraBounds,
  DEFAULT_CAMERA,
  frameTargets,
  smooth,
  stageFrame,
  type CameraOptions,
  type Rect,
} from '../render/camera';
import { commandLook } from '../render/command';
import { BombView } from '../render/bombView';
import { CommandView } from '../render/CommandView';
import { isDecisiveHit } from '../render/decisive';
import { characterOfFighter, colorValue } from '../render/fighterLook';
import { FighterView, characterTextureKey } from '../render/FighterView';
import { CHARACTER_FX, FxLayer, type CharacterFx } from '../render/fx';
import { FX_TEXTURE } from '../render/fxTextures';
import {
  hitStrength,
  spawnDust,
  spawnHitBurst,
  spawnRespawnGlow,
  spawnTrailPuff,
  TRAIL_MIN_KNOCKBACK,
} from '../render/impact';
import { exitDirection, koEdgePoint } from '../render/koEdge';
import { hitTrauma, Shake } from '../render/shake';
import { SlowMo } from '../render/slowmo';
import { StageView } from '../render/stageView';
import { fighterPose } from '../rig/fighterPose';
import { cssColor, fighterColor } from '../ui/theme';
import { getPlayerName, localNames, playerTag } from '../profile/playerName';
import { createTutorialGame, TUTORIAL_CHARACTERS, TutorialDirector } from '../tutorial/director';
import { DUMMY } from '../tutorial/lessons';
import type { HudScene } from './HudScene';
import { RENDER_SCALE, VIEW } from '../render/resolution';

const STAGE_DEBUG_COLOR = 0x80ed99;
const HITBOX_COLOR = 0xff3b30;
const HURTBOX_COLOR = 0xffd166;
const HURTBOX_INVULN_COLOR = 0x9aa0a6;
/** Pulo de posição maior que isso entre ticks (respawn) não é interpolado. */
const TELEPORT_PX = 150;
const CAMERA_RATE = 5;
/** Ticks de clarão branco em quem leva golpe (mais nos golpes fortes). */
const FLASH_TICKS = 3;
/** Ticks piscando na cor do contra-ataque (quem contra-atacou e quem levou). */
const COUNTER_FLASH_TICKS = 10;
/** Tremor do KO (trauma, 0..1). */
const KO_TRAUMA = 0.8;
/** Golpe que decide a luta: câmera lenta (tempo real e escala) e zoom em quem voa. */
const DECISIVE_SLOWMO_MS = 1300;
const DECISIVE_SLOWMO_SCALE = 0.2;
const FOCUS_CAMERA_RATE = 12;
const FOCUS_CAMERA: CameraOptions = {
  ...DEFAULT_CAMERA,
  padding: 90,
  minWidth: 520,
  minHeight: 300,
  maxZoom: 1.7,
};
/** Luta que acabou sem o golpe decisivo aparecer (caiu sozinho): câmera lenta mais curta. */
const FINAL_KO_SLOWMO_MS = 700;
const FINAL_KO_SLOWMO_SCALE = 0.35;
/** Ticks depois do fim da luta antes da tela de resultado (dá tempo de ver o último KO). */
const RESULT_DELAY_TICKS = 60;
/** Depois de voltar da pausa, ignora pedir pausa de novo por este tempo (a tecla que voltou). */
const PAUSE_COOLDOWN_MS = 250;
/** Teclas que pausam: Enter, Esc e Start (o Select do controle abre a cola de comandos). */
const PAUSE_KEYS = Menu.CONFIRM | Menu.BACK | Menu.START;
/** Online: os dois lados trocam o hash do estado a cada tantos ticks (0,5 s). */
const HASH_EVERY_TICKS = 30;
/**
 * Câmera da luta: enquadra os lutadores acima dos painéis do HUD (que, com 3
 * ou 4, ocupam a largura toda embaixo).
 */
const FIGHT_CAMERA: CameraOptions = { ...DEFAULT_CAMERA, insetBottom: 110 };

/** Camadas de desenho (depth do Phaser). */
const DEPTH = {
  background: -10,
  stage: 0,
  decoration: 2,
  /** Rastro de arremesso e poeira: atrás dos lutadores. */
  backFx: 5,
  fighters: 10,
  fx: 20,
  projectiles: 25,
  ui: 30,
  debug: 40,
};

/** Registro do Phaser: modo debug ligado (overlay de texto + caixas). */
export const DEBUG_KEY = 'debug';

/** O que foi escolhido nos menus: personagem de cada jogador, mapa e times. */
export interface MatchSetup {
  /** Id da ficha de cada jogador, na ordem. */
  characters: readonly string[];
  stageId: string;
  /** Time de cada jogador (sem valor ou null: todos contra todos). */
  teams?: readonly number[] | null;
  /** Fogo amigo (só vale com times). */
  friendlyFire?: boolean;
  /** Local: o controle de cada jogador (sem isso, o de mesmo índice). */
  pads?: readonly number[];
  /** Local: o nível do bot de cada lugar (sem valor ou null: todos são gente). */
  bots?: BotSlots | null;
}

/** Dados para abrir a luta: o que foi escolhido nos menus, ou um replay para assistir. */
export interface FightData extends Partial<MatchSetup> {
  replay?: Replay;
  /** Abre o tutorial (Crocko contra o boneco de treino) em vez de uma luta. */
  tutorial?: boolean;
  /** Nome de quem joga com cada lutador (sem: o do navegador no P1; num replay, nenhum). */
  names?: readonly (string | null)[];
}

/** O setup da partida online (o que a sala mandou). */
function matchSetup(match: OnlineMatch): MatchSetup {
  return {
    characters: match.characters,
    stageId: match.stageId,
    teams: match.teams,
    friendlyFire: match.friendlyFire,
  };
}

/** Telas para onde dá para sair da luta (pausa e resultado). */
export type LeaveTarget = 'select' | 'stage' | 'title' | 'online';

interface PrevPos {
  x: number;
  y: number;
}

/**
 * Luta: roda o sim em passo fixo e desenha o estado interpolado.
 *
 * Online (sala aberta), os inputs passam pelo lockstep da sala: o tick só roda
 * quando o input dos dois chegou, e os dois lados veem a mesma luta.
 */
/** Frames que o Tauba leva para se juntar de novo depois de voltar do teleporte que some. */
const REAPPEAR_FADE = 8;

/** Transparência do corpo se desfazendo antes do teleporte que some e se juntando depois. */
function quitAlpha(f: Fighter): number {
  const move = f.state === 'attack' && f.move === 'special' ? currentMove(f) : null;
  if (!move || !teleportVanishes(move)) return 1;
  const frame = moveFrame(f);
  if (frame <= move.startup) return 1 - 0.65 * (frame / move.startup);
  const back = frame - move.startup - move.active;
  return back > 0 && back <= REAPPEAR_FADE ? 0.35 + 0.65 * (back / REAPPEAR_FADE) : 1;
}

/**
 * Online: sem quadro por este tempo, a luta passa a avançar em segundo plano.
 * Pouco mais de 2 quadros a 60 Hz: curto para não perder ticks quando o navegador
 * só freia os quadros (1 por segundo), sem parar de vez.
 */
const BACKGROUND_AFTER_MS = 40;
/** Online: de quanto em quanto tempo a luta avança em segundo plano. */
const BACKGROUND_BEAT_MS = 8;

export class FightScene extends Phaser.Scene {
  state!: GameState;
  /** Último input enviado ao sim, por jogador (para o overlay de debug). */
  lastInputs: InputMask[] = [];
  /** Ticks desde que a luta acabou. */
  overTicks = 0;
  /** KOs, quedas e dano de cada jogador nesta luta. */
  stats: MatchStats = createStats(0);
  setup: MatchSetup = { characters: PLAYABLE_CHARACTERS.slice(0, 2), stageId: STAGES[0]?.id ?? '' };
  /** Nome de quem joga com cada lutador (null ou sem valor: aparece "P2"). */
  names: (string | null)[] = [];
  /**
   * Atraso de input por jogador, para sentir o netcode por atraso sem rede
   * (`?atraso=3` na URL, ou as teclas do modo debug). Vale entre lutas.
   */
  readonly inputDelay = new InputDelay(delaysFromSearch(window.location.search));
  /** Replay sendo assistido (null = luta de verdade, com os controles). */
  playback: Replay | null = null;
  /** No fim de um replay: reproduziu a luta gravada? (null = ainda rodando, ou luta de verdade) */
  replayOk: boolean | null = null;
  /** Sala online (null = jogo local). */
  net: OnlineSession | null = null;
  /** Online: o último tick não rodou porque faltava o input do outro jogador. */
  stalled = false;
  /** Online: há quanto tempo está parado esperando o input do outro (ms). */
  stalledMs = 0;
  /** Tutorial em andamento (null = luta de verdade ou replay). */
  tutorial: TutorialDirector | null = null;
  /** Bots da luta local (null = só gente, ou assistindo a um replay). */
  botPlayers: BotPlayers | null = null;
  /** Tutorial: o "!" em cima do boneco quando ele vai atacar. */
  private tutorialMark: Phaser.GameObjects.Text | null = null;
  /** Tutorial: o último tick ainda foi na escolha de teclado ou controle. */
  private tutorialChoosing = false;
  /** Select de algum controle apertado no tick anterior (cola de comandos; tutorial: ver de novo). */
  private prevPadSelect = true;

  /** Gravação da luta em andamento (seed + inputs de cada tick). */
  private recording: Replay | null = null;
  /** A gravação fechou: a luta acabou e o replay está completo. */
  private recorded = false;

  /** Online: id da partida que está rodando (muda na revanche). */
  private matchId = -1;
  /** Online: o menu de pausa estava aberto no tick anterior. */
  private menuWasOpen = false;
  /** Já pediu para sair da luta: não faz mais nada até a cena fechar. */
  private leaving = false;
  private readonly loop = new FixedStepLoop();
  /** Quando foi o último quadro desenhado (`update`), em ms do relógio do navegador. */
  private lastFrameAt = 0;
  /** Quando a luta avançou pela última vez (num quadro ou em segundo plano). */
  private lastAdvanceAt = 0;
  /** Online: a luta avançou em segundo plano depois do último quadro. */
  private ranInBackground = false;
  private controls!: InputManager;
  private pauseRequested = false;
  /** Teclas fixas (Enter, Esc, Start) no tick anterior: pausa só no aperto. */
  private prevSystem: MenuMask = 0;
  private resumedAt = 0;
  private prev: PrevPos[] = [];
  private lastStates: FighterState[] = [];
  /** Peça na mão de cada lutador no último tick (para a fumaça quando ela aparece). */
  private lastProps: (string | null)[] = [];
  /** O contra-ataque de cada lutador já tinha pegado alguém no tick anterior. */
  private lastCaught: boolean[] = [];
  /**
   * Frame do especial de cada lutador no tick anterior: no hitstop o frame fica
   * parado vários ticks, e o efeito de um frame só pode sair uma vez.
   */
  private lastSpecialFrame: number[] = [];
  /** Cada lutador segurava o palheiro (mão com o socket `ember`) no tick anterior. */
  private lastHeldCig: boolean[] = [];
  /** Último frame do especial visto pela aura (o hitstop repete o frame). */
  private auraFrame: number[] = [];
  private views: FighterView[] = [];
  private fx!: FxLayer;
  private backFx!: FxLayer;
  /** A bomba do Thom4o: no peito, relógio, cadeado, passagem e explosão. */
  private bombView!: BombView;
  /** Marcador em cima da cabeça de cada lutador no último frame (px), ou null se sumido. */
  private markers: ({ x: number; y: number } | null)[] = [];
  private readonly shake = new Shake();
  private readonly slowMo = new SlowMo();
  /** Câmera sem o tremor (o tremor é somado só na hora de posicionar). */
  private camPos = { x: 0, y: 0, zoom: 1 };
  /** Tick até o qual cada lutador fica branco (clarão do impacto). */
  private flashUntil: number[] = [];
  /** Pisca colorido do contra-ataque (`counter.color`): até que tick e em que cor. */
  private colorFlash: ({ until: number; color: number } | undefined)[] = [];
  /** Lutador em foco na câmera lenta do golpe decisivo. */
  private focus: number | null = null;
  /** O golpe decisivo (ou o KO final) já ganhou câmera lenta nesta luta. */
  private decisiveShown = false;
  private projectileImages: Phaser.GameObjects.Image[] = [];
  /** Bonequinho de cada lutador (`summon` do personagem), criado no 1º uso. */
  private summons: Phaser.GameObjects.Image[] = [];
  /** Último frame do especial visto pelo bonequinho (o hitstop repete o frame). */
  private summonFrame: number[] = [];
  /** Golpe sorteado do bonequinho no especial atual. */
  private summonStrike: string[] = [];
  private projectileTrails: Phaser.GameObjects.Image[] = [];
  /** Bola solta de cada lutador (o saque e a provocação do Igão), criada no 1º uso. */
  private looseBalls: Phaser.GameObjects.Image[] = [];
  private overlayGfx!: Phaser.GameObjects.Graphics;
  private debugGfx!: Phaser.GameObjects.Graphics;
  private bubbles: Phaser.GameObjects.Text[] = [];
  /** Nome de cada jogador em cima da cabeça, em cima do marcador. */
  private nameTags: Phaser.GameObjects.Text[] = [];
  /** Comando e contador "N HITS" de quem tem agarrão com combo (o Meia); null nos outros. */
  private commands: (CommandView | null)[] = [];
  /** Tick até quando o agarrado dá o tranco de um golpe do combo. */
  private joltUntil: number[] = [];
  /** Segurando alguém no tick anterior (para saber quando o combo caiu no meio). */
  private lastGrabbing: boolean[] = [];
  /** O "buzz" do comando errado já tocou neste especial. */
  private commandMissed: boolean[] = [];
  private stageView!: StageView;

  constructor() {
    super('fight');
  }

  init(data: FightData): void {
    this.playback = data.replay ?? null;
    this.tutorial = data.tutorial ? new TutorialDirector() : null;
    this.net = this.tutorial ? null : getOnline();
    this.leaving = false;
    const replay = data.replay;
    // contra o bot (só no mesmo PC): o bot é o lugar com nível
    const bots = !replay && !this.tutorial && !this.net && hasBots(data.bots) ? data.bots : null;
    // online, os nomes vêm da sala a cada partida (newMatch)
    this.names = data.names
      ? [...data.names]
      : replay
        ? []
        : this.tutorial
          ? [getPlayerName()]
          : bots
            ? seatNames(bots, localNames())
            : localNames();
    this.setup = replay
      ? {
          characters: replay.characters,
          stageId: replay.stageId,
          teams: replay.teams ?? null,
          friendlyFire: replay.rules.friendlyFire === true,
        }
      : {
          characters: this.tutorial
            ? TUTORIAL_CHARACTERS
            : (data.characters ?? PLAYABLE_CHARACTERS.slice(0, 2)),
          stageId: data.stageId ?? STAGES[0]?.id ?? '',
          teams: data.teams ?? null,
          friendlyFire: data.friendlyFire === true,
          ...(data.pads ? { pads: data.pads } : {}),
          ...(bots ? { bots } : {}),
        };
  }

  create(): void {
    // debug ligado por padrão só no `pnpm dev` (` liga e desliga)
    if (this.registry.get(DEBUG_KEY) === undefined) {
      this.registry.set(DEBUG_KEY, import.meta.env.DEV);
    }
    this.views = [];
    this.projectileImages = [];
    this.projectileTrails = [];
    this.looseBalls = [];
    this.summons = [];
    this.fx = new FxLayer(this, DEPTH.fx);
    this.backFx = new FxLayer(this, DEPTH.backFx);
    this.bombView = new BombView(this, DEPTH.ui, this.fx, this.shake);
    this.newMatch();
    this.controls = new InputManager();
    this.pauseRequested = false;
    this.prevSystem = PAUSE_KEYS; // segurado desde o menu não pausa
    const requestPause = () => {
      // online a luta não para: perder o foco não abre o menu
      if (!this.net) this.pauseRequested = true;
    };
    // trocar de janela ou de aba no meio da luta pausa
    this.game.events.on(Phaser.Core.Events.BLUR, requestPause);
    this.game.events.on(Phaser.Core.Events.HIDDEN, requestPause);
    this.events.on(Phaser.Scenes.Events.RESUME, this.onResume);
    // online a luta não pode parar deste lado (os outros esperam o input daqui): com a
    // aba escondida, sem quadros, ela segue por um timer que o navegador não freia
    const stopHeartbeat = this.net
      ? startHeartbeat(BACKGROUND_BEAT_MS, this.backgroundBeat)
      : undefined;
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      stopHeartbeat?.();
      this.controls.destroy();
      this.game.events.off(Phaser.Core.Events.BLUR, requestPause);
      this.game.events.off(Phaser.Core.Events.HIDDEN, requestPause);
      this.events.off(Phaser.Scenes.Events.RESUME, this.onResume);
    });

    this.stageView = new StageView(this, getStage(this.state.stageId), DEPTH);
    this.views = this.state.fighters.map((f) =>
      new FighterView(this, f.character, toPx(f.stats.height)).setDepth(DEPTH.fighters + f.id),
    );
    this.commands = this.state.fighters.map((f) =>
      CHARACTER_FX[f.character]?.combo
        ? new CommandView(this, DEPTH.ui, colorValue(characterOfFighter(f).colors.secondary))
        : null,
    );
    this.overlayGfx = this.add.graphics().setDepth(DEPTH.ui);
    this.debugGfx = this.add.graphics().setDepth(DEPTH.debug);
    this.bubbles = this.state.fighters.map(() =>
      this.add
        .text(0, 0, '', {
          fontFamily: 'sans-serif',
          fontSize: '18px',
          fontStyle: 'bold',
          color: '#111111',
          backgroundColor: '#ffffff',
          padding: { x: 8, y: 5 },
        })
        .setOrigin(0.5, 1)
        .setDepth(DEPTH.ui)
        .setVisible(false),
    );
    this.nameTags = this.state.fighters.map((f) =>
      this.add
        .text(0, 0, '', {
          fontFamily: 'sans-serif',
          fontSize: '17px',
          fontStyle: 'bold',
          color: cssColor(fighterColor(this.state.fighters, f.id)),
          stroke: '#0b0e16',
          strokeThickness: 4,
          // a câmera aproxima: texto em resolução maior para não borrar
          resolution: 2,
        })
        .setOrigin(0.5, 1)
        .setDepth(DEPTH.ui)
        .setVisible(false),
    );

    const cam = this.cameras.main;
    const target = this.cameraTarget(0);
    this.camPos = { ...target };
    cam.setZoom(target.zoom * RENDER_SCALE);
    cam.centerOn(target.x, target.y);

    this.tutorialMark = this.tutorial
      ? this.add
          .text(0, 0, '!', {
            fontFamily: '"Arial Black", sans-serif',
            fontSize: '54px',
            color: '#ffd166',
            stroke: '#0b0e16',
            strokeThickness: 8,
          })
          .setOrigin(0.5, 1)
          .setDepth(DEPTH.ui)
          .setVisible(false)
      : null;

    // no tutorial, o painel das lições fica no lugar do HUD
    this.scene.launch(this.tutorial ? 'tutorial' : 'hud');
    this.scene.launch('debug');
    music.play(this, 'luta');
  }

  override update(_time: number, delta: number): void {
    // a pausa e o resultado rodam antes desta cena no quadro: podem já ter pedido a saída
    if (this.leaving || this.followRoom()) return;
    if (this.wantsPause()) {
      this.openPause();
      // online o menu abre por cima e a luta continua
      if (!this.net) return;
    }
    const now = performance.now();
    // o tempo que já rodou em segundo plano não conta de novo neste quadro
    const elapsed = this.ranInBackground ? Math.min(delta, now - this.lastAdvanceAt) : delta;
    this.ranInBackground = false;
    this.lastFrameAt = now;
    this.lastAdvanceAt = now;
    const alpha = this.advance(elapsed);
    this.drawFighters(alpha);
    this.drawProjectiles(alpha);
    this.updateTaunts(alpha);
    this.updateTutorialMark(alpha);
    this.updateCamera(alpha, delta);
  }

  /** Roda os ticks que cabem em `delta` ms. Devolve o alpha para interpolar o desenho. */
  private advance(delta: number): number {
    const timeScale = this.slowMo.update(delta);
    if (!this.slowMo.active) this.focus = null;
    const alpha = this.loop.advance(delta * timeScale, () => {
      this.tick();
    });
    if (!this.stalled) {
      this.stalledMs = 0;
      return alpha;
    }
    // parado esperando o outro jogador: desenha o último tick, sem interpolar
    this.stalledMs += delta;
    return 1;
  }

  /**
   * Online, sem quadros (aba escondida, janela coberta ou minimizada): a luta
   * avança por aqui, sem desenhar, para os outros não ficarem esperando. O
   * lutador deste lado fica parado (perder o foco solta as teclas). Segue a sala
   * daqui também: sem isso, quem votou na revanche e foi para outra janela não
   * começa a partida nova, e todos ficam esperando o input dele.
   */
  private readonly backgroundBeat = (): void => {
    if (this.leaving || !this.net || !this.scene.isActive()) return;
    const now = performance.now();
    if (now - this.lastFrameAt < BACKGROUND_AFTER_MS) return;
    if (this.followRoom() || !this.onlineMatch) return;
    const elapsed = now - this.lastAdvanceAt;
    this.lastAdvanceAt = now;
    this.ranInBackground = true;
    this.advance(elapsed);
  };

  /** Tutorial: "!" pulando em cima do boneco antes de ele atacar. */
  private updateTutorialMark(alpha: number): void {
    const mark = this.tutorialMark;
    const dummy = this.state.fighters[DUMMY];
    if (!mark || !this.tutorial || !dummy) return;
    const show = this.tutorial.warning(this.state) && dummy.state !== 'ko';
    mark.setVisible(show);
    if (!show) return;
    const r = this.renderRect(dummy, alpha);
    const top = r.y + r.h - (this.views[DUMMY]?.height ?? r.h);
    const bounce = Math.abs(Math.sin(this.game.loop.time / 90)) * 8;
    mark.setPosition(r.x + r.w / 2, top - 30 - bounce);
  }

  /** Partida online em andamento (null = jogo local, ou assistindo a um replay). */
  get onlineMatch(): OnlineMatch | null {
    return this.playback ? null : (this.net?.match ?? null);
  }

  /**
   * Online: segue a tela da sala. Sala acabou ou mudou de tela: sai da luta
   * (devolve true). Partida nova (revanche): começa de novo aqui mesmo.
   */
  private followRoom(): boolean {
    const net = this.net;
    if (!net) return false;
    // com a luta já no resultado, a sala que acabou só é avisada lá (dá para salvar o replay)
    if (net.ended && (this.ended || this.playback)) return false;
    const route = onlineRoute(net, 'fight');
    if (route) {
      this.exit(route.scene, route.data);
      return true;
    }
    const match = net.match;
    if (match && match.seq !== this.matchId) {
      // revanche com menos gente (alguém saiu da sala): monta a luta de novo, com HUD e lutadores certos
      if (match.characters.length !== this.state.fighters.length) {
        this.exit('fight', matchSetup(match));
        return true;
      }
      this.playback = null;
      this.rematch();
    }
    return false;
  }

  /** Replay da luta que acabou (ou o que está sendo assistido), para ver de novo ou salvar. */
  get replay(): Replay | null {
    return this.playback ?? (this.recorded ? this.recording : null);
  }

  /** Seed da luta em andamento (ou do replay sendo assistido). */
  get seed(): number {
    return (this.playback ?? this.recording)?.seed ?? 0;
  }

  /** A luta chegou ao fim (num replay: a fita acabou, mesmo que a luta tenha saído diferente). */
  get ended(): boolean {
    if (this.state.phase === 'over') return true;
    return this.playback !== null && this.state.tick >= replayLength(this.playback);
  }

  /**
   * Começa uma luta nova (início e revanche), com os mesmos personagens e mapa.
   * Assistindo a um replay, começa o replay do tick 0.
   */
  newMatch(): void {
    if (this.tutorial) {
      // o tutorial não é gravado: o roteiro mexe no palco entre os ticks
      this.recording = null;
      this.state = createTutorialGame(newSeed());
      this.tutorial.begin(this.state);
    } else if (this.playback) {
      this.recording = null;
      this.state = replayGame(this.playback);
    } else {
      // online: personagens, mapa e seed são os da partida da sala (iguais nos dois lados)
      const match = this.net?.match;
      if (match) {
        this.matchId = match.seq;
        this.setup = matchSetup(match);
        this.names = this.net?.matchNames() ?? [];
      }
      // a seed é sorteada fora do sim; dentro dele, tudo sai dela
      const seed = match?.seed ?? newSeed();
      const teams = this.setup.teams ? [...this.setup.teams] : null;
      const rules = rulesFor({ teams, friendlyFire: this.setup.friendlyFire === true });
      this.recording = createReplay({ ...this.setup, teams, rules, seed });
      this.state = replayGame(this.recording);
    }
    // bots novos a cada luta (num replay, os inputs gravados já são os deles)
    const bots = this.setup.bots;
    this.botPlayers =
      !this.playback && !this.tutorial && !this.net && hasBots(bots)
        ? new BotPlayers(bots, this.seed)
        : null;
    this.recorded = false;
    this.replayOk = null;
    this.inputDelay.reset();
    this.stalled = false;
    this.stalledMs = 0;
    this.menuWasOpen = false;
    this.stats = createStats(this.state.fighters.length);
    this.prev = this.state.fighters.map((f) => ({ x: f.x, y: f.y }));
    this.lastStates = this.state.fighters.map((f) => f.state);
    this.lastProps = this.state.fighters.map(() => null);
    this.lastCaught = this.state.fighters.map(() => false);
    this.lastSpecialFrame = this.state.fighters.map(() => 0);
    this.lastHeldCig = this.state.fighters.map(() => false);
    this.auraFrame = this.state.fighters.map(() => 0);
    this.summonFrame = this.state.fighters.map(() => 0);
    for (const img of this.summons) img.setVisible(false);
    this.joltUntil = this.state.fighters.map(() => 0);
    this.lastGrabbing = this.state.fighters.map(() => false);
    this.commandMissed = this.state.fighters.map(() => false);
    for (const c of this.commands) c?.clear();
    this.bombView.clear();
    this.overTicks = 0;
    this.loop.reset();
    this.fx.clear();
    this.backFx.clear();
    this.shake.reset();
    this.slowMo.reset();
    this.flashUntil = [];
    this.colorFlash = [];
    this.focus = null;
    this.decisiveShown = false;
  }

  /** Assiste ao replay da luta que acabou (ou de novo ao que está passando). */
  watchReplay(): void {
    const replay = this.replay;
    if (!replay) return;
    this.playback = replay;
    this.rematch();
  }

  /** Sai do replay e joga a mesma luta (personagens e mapa) de verdade. */
  playLive(): void {
    this.playback = null;
    // replay aberto de arquivo não tem nomes: quem joga agora é quem está neste navegador
    const bots = this.setup.bots;
    if (!this.net) this.names = hasBots(bots) ? seatNames(bots, localNames()) : localNames();
    this.rematch();
  }

  /** Revanche (resultado) ou recomeçar (pausa): mesma luta do zero, com a contagem. */
  rematch(): void {
    this.scene.stop('result');
    if (this.net) this.scene.stop('pause');
    this.newMatch();
    this.controls.suppressHeld();
    this.pauseRequested = false;
    // o Enter que confirmou a revanche ainda está apertado: não é um pedido de pausa
    this.prevSystem = PAUSE_KEYS;
  }

  /** Sai da luta para outra tela, levando o que foi escolhido. */
  leave(target: LeaveTarget): void {
    const net = this.net;
    if (net?.ended && target !== 'title') target = 'online';
    if (net && !net.ended && (target === 'select' || target === 'stage')) {
      // online: a sala inteira troca de tela (quem entrou pede ao host) e a luta segue a sala
      net.openSelect();
      return;
    }
    if (target === 'title') this.exit('title', { menu: true });
    else if (target === 'online') this.exit('online', { ended: net?.ended ?? 'quit' });
    else this.exit(target, this.setup);
  }

  /** Fecha a luta e o que está por cima dela, e abre outra tela. */
  private exit(scene: string, data: object): void {
    if (this.leaving) return;
    this.leaving = true;
    if (scene === 'title' || scene === 'online') closeOnline();
    for (const key of ['hud', 'tutorial', 'debug', 'pause', 'result']) this.scene.stop(key);
    this.scene.start(scene, data);
  }

  /** Esc, Enter ou Start do controle (ou perder o foco), com a luta ainda rolando. */
  private wantsPause(): boolean {
    const requested = this.pauseRequested;
    this.pauseRequested = false;
    if (!requested || this.ended || this.scene.isActive('pause')) return false;
    return this.game.loop.time - this.resumedAt >= PAUSE_COOLDOWN_MS;
  }

  private openPause(): void {
    playSfx(this, 'ui_confirm');
    this.scene.launch('pause');
    if (!this.net) this.scene.pause();
  }

  /** Voltando da pausa: o que estiver apertado só conta depois de soltar. */
  private readonly onResume = (): void => {
    this.controls.suppressHeld();
    this.inputDelay.reset();
    this.pauseRequested = false;
    this.prevSystem = PAUSE_KEYS;
    // o Select que fechou a pausa não é um "ver de novo"
    this.prevPadSelect = true;
    this.resumedAt = this.game.loop.time;
  };

  /** Tutorial, na vez do jogador: mostra de novo a demonstração (Tab, Select ou o botão). */
  replayTutorialDemo(): void {
    if (this.tutorial?.phase !== 'try') return;
    playSfx(this, 'ui_confirm');
    this.tutorial.replayDemo(this.state);
  }

  private onPadSelect(): void {
    if (this.tutorial) this.replayTutorialDemo();
    else if (this.scene.isActive('hud')) {
      (this.scene.get('hud') as HudScene).toggleQuickControls('pad');
    }
  }

  private tick(): void {
    // lê os controles mesmo num replay: as teclas de pausa vêm daqui
    const pads = this.net ? undefined : this.setup.pads;
    const sampled = this.controls.sample(this.state.fighters.length, pads);
    let system = this.controls.system & PAUSE_KEYS;
    // Select do controle: na luta abre a cola de comandos; no tutorial, "ver de novo"
    // (a pausa fica no Start)
    const select = this.controls.padSelect;
    if (select) system &= ~Menu.BACK;
    if (select && !this.prevPadSelect) this.onPadSelect();
    this.prevPadSelect = select;
    // tutorial: na escolha de teclado ou controle, Enter e Esc são da escolha (e o Enter
    // que escolheu pode chegar aqui só no tick seguinte, já fora dela)
    const choosing = this.tutorial?.phase === 'intro';
    if (system & ~this.prevSystem && !choosing && !this.tutorialChoosing) {
      this.pauseRequested = true;
    }
    this.tutorialChoosing = choosing;
    this.prevSystem = system;

    const inputs = this.nextInputs(sampled);
    this.stalled = inputs === null;
    if (!inputs) return;
    for (const [i, f] of this.state.fighters.entries()) this.prev[i] = { x: f.x, y: f.y };
    if (this.ended) {
      this.overTicks++;
      if (this.overTicks === RESULT_DELAY_TICKS) this.scene.launch('result');
    }
    this.lastInputs = inputs;
    this.stepRecorded(inputs);
    this.tutorial?.afterStep(this.state);
    this.checkHash();
    recordEvents(this.stats, this.state.events);
    this.handleEvents();
    this.bombView.step(this.state);
    this.spawnTrails();
    this.spawnFx();
    this.lateTauntVoices();
    this.fx.step();
    this.backFx.step();
  }

  /**
   * Inputs do tick: do replay, dos controles (jogo local) ou do lockstep da sala
   * (online). Online, null = ainda falta o input do outro jogador: o tick não roda.
   */
  private nextInputs(sampled: readonly InputMask[]): InputMask[] | null {
    if (this.playback) return replayInputs(this.playback, this.state.tick);
    // tutorial: qualquer controle mexe o Crocko (na demonstração, o roteiro joga)
    if (this.tutorial) {
      return this.tutorial.inputs(
        this.state,
        sampled.reduce((a, b) => a | b, NO_INPUT),
      );
    }
    const net = this.net;
    const match = net?.match;
    if (!net || !match) return this.localInputs(sampled);
    // a sala já está em outra partida e esta cena ainda não a seguiu: a fita dela não é desta luta
    if (match.seq !== this.matchId) return null;
    // os inputs que faltam para o outro lado continuam indo, mesmo depois do fim
    if (this.state.phase === 'over') {
      net.sendInputs();
      return this.state.fighters.map(() => NO_INPUT);
    }
    // este PC é um jogador só: vale qualquer um dos controles. Com o menu aberto, nada
    const menuOpen = this.scene.isActive('pause');
    if (this.menuWasOpen && !menuOpen) this.controls.suppressHeld();
    this.menuWasOpen = menuOpen;
    const mine = menuOpen ? NO_INPUT : sampled.reduce((a, b) => a | b, NO_INPUT);
    match.lockstep.addLocal(mine);
    net.sendInputs();
    return match.lockstep.ready() ? match.lockstep.step() : null;
  }

  /**
   * Jogo local: os inputs de cada um (com o atraso de teste, se houver). Contra o
   * bot, qualquer controle mexe em quem é gente, e o bot decide o dele olhando o
   * estado (sem atraso: ele já reage com o tempo dele).
   */
  private localInputs(sampled: readonly InputMask[]): InputMask[] {
    const bots = this.botPlayers;
    const slots: BotSlots | null | undefined = this.setup.bots;
    if (!bots || !slots) return this.inputDelay.push(sampled);
    const delayed = this.inputDelay.push(humanInputs(sampled, slots));
    return bots.apply(this.state, delayed);
  }

  /** O que o bot do lutador `id` está fazendo (overlay de debug; null = não é bot). */
  botDoing(id: number): string | null {
    return this.botPlayers?.doing(id) ?? null;
  }

  /** Online: de tempos em tempos (e no fim da luta), manda o hash do estado para comparar. */
  private checkHash(): void {
    const net = this.net;
    if (!net || !this.onlineMatch || this.overTicks > 0) return;
    const over = this.state.phase === 'over';
    if (over || this.state.tick % HASH_EVERY_TICKS === 0) {
      net.reportHash(this.state.tick, hashState(this.state));
    }
  }

  /**
   * Avança o sim 1 tick. Luta de verdade: grava os inputs até ela acabar e fecha
   * a gravação com o hash do estado final. Replay: no fim da fita, confere se a
   * luta chegou ao mesmo estado da gravação.
   */
  private stepRecorded(inputs: readonly InputMask[]): void {
    const wasOver = this.state.phase === 'over';
    if (this.recording && !wasOver) recordInputs(this.recording, inputs);
    stepGame(this.state, inputs);
    if (this.recording && !wasOver && this.state.phase === 'over') {
      finishReplay(this.recording, this.state);
      this.recorded = true;
    }
    if (
      this.playback &&
      this.replayOk === null &&
      this.state.tick === replayLength(this.playback)
    ) {
      this.replayOk = replayMatches(this.playback, this.state);
      if (!this.replayOk) {
        console.warn('Replay: o estado final não bate com o gravado (outra versão das regras?).');
      }
    }
  }

  /** Efeitos do que aconteceu no tick (`state.events`). */
  private handleEvents(): void {
    for (const e of this.state.events) {
      switch (e.type) {
        case 'hit':
          if (e.kind === 'combo') {
            this.onComboHit(e);
          } else {
            this.onHit(e);
            if (e.kind === 'throw' && e.combo !== undefined) this.onComboFinish(e);
          }
          // pegou mais fraco (a aura cortou o dano): a estrelinha e o "plim", menores
          if (e.reduced) this.onAuraPass(e, true);
          break;
        case 'ko':
          this.onKo(e);
          break;
        case 'respawn':
          this.onRespawn(e.fighter);
          break;
        case 'action':
          this.onAction(e.fighter, e.action);
          break;
        case 'grab':
          playSfx(this, 'grab');
          this.bombView.onGrab(this.state, e.attacker);
          break;
        case 'aura':
          this.onAuraPass(e);
          break;
        case 'bounce':
          this.onBounce(e);
          break;
        case 'reflect':
          this.onReflect(e);
          break;
        case 'bomb':
          this.bombView.onEvent(this.state, e, this.views);
          break;
      }
    }
  }

  private onHit(e: HitEvent): void {
    const victim = this.state.fighters[e.victim];
    if (!victim) return;
    const kb = toPx(e.knockback);
    const strength = hitStrength(kb);
    spawnHitBurst(this.fx, {
      x: toPx(e.x),
      y: toPx(e.y),
      dirX: victim.kbx,
      dirY: victim.kby,
      strength,
      color: fighterColor(this.state.fighters, e.attacker),
    });
    this.shake.add(hitTrauma(kb));
    const sound = strength > 0.6 ? 'hit_heavy' : strength > 0.25 ? 'hit_medium' : 'hit_light';
    playSfx(this, sound, { volume: 0.85 + 0.25 * strength });
    if (e.kind === 'counter') {
      playSfx(this, 'counter');
      this.spawnCounterHitFx(e);
    }
    this.flashUntil[e.victim] = this.state.tick + FLASH_TICKS + Math.round(3 * strength);
    if (!this.decisiveShown && isDecisiveHit(this.state, e.victim)) {
      this.decisiveShown = true;
      this.focus = e.victim;
      this.slowMo.trigger(DECISIVE_SLOWMO_MS, DECISIVE_SLOWMO_SCALE);
    }
  }

  /**
   * Golpe do combo durante o agarrão (o Meia): faísca na altura do golpe, linha de
   * velocidade, o "pá", um tremor leve e o tranco no agarrado, sem congelar; o
   * contador sobe.
   */
  private onComboHit(e: HitEvent): void {
    const holder = this.state.fighters[e.attacker];
    const victim = this.state.fighters[e.victim];
    const view = holder ? this.views[holder.id] : undefined;
    const combo = holder ? CHARACTER_FX[holder.character]?.combo : undefined;
    if (!holder || !victim || !view || !combo) return;
    const n = e.combo ?? 1;
    this.commands[holder.id]?.hit(n, false);
    const side = holder.facing;
    // altura de cada golpe, na ordem do clipe (`MEIA_COMBO`): jab, chute baixo,
    // gancho e chute alto (fração da altura, a partir do meio do corpo)
    const heights = [-0.24, 0.3, -0.34, -0.3];
    const x = toPx(victim.x + victim.w / 2) - side * toPx(victim.w) * 0.3;
    const y =
      toPx(victim.y + victim.h / 2) + toPx(victim.h) * (heights[(n - 1) % heights.length] ?? 0);
    const texture = characterTextureKey(holder.character);
    // tamanhos pela altura do corpo do agarrado
    const h = toPx(victim.h);
    const spark = pick(combo.sparks);
    const streak = pick(combo.streaks);
    this.fx.spawn({
      texture,
      frame: spark,
      x,
      y,
      life: 8,
      scale: this.fxScale(texture, spark, h * 0.3),
      scaleEnd: this.fxScale(texture, spark, h * 0.45),
      rotation: Math.random() * Math.PI,
    });
    this.fx.spawn({
      texture,
      frame: streak,
      x: x - side * 4,
      y: y + (Math.random() - 0.5) * 6,
      originX: side === 1 ? 1 : 0,
      flipX: side === -1,
      vx: side * 1.2,
      life: 7,
      scale: this.fxScale(texture, streak, h * 0.14),
      alpha: 0.9,
    });
    this.shake.add(0.06);
    this.flashUntil[victim.id] = this.state.tick + 1;
    this.joltUntil[victim.id] = this.state.tick + 3;
    if (combo.hitSound) playSfx(this, combo.hitSound);
  }

  /** Escala para a peça `frame` do atlas ficar com `height` px de mundo de altura. */
  private fxScale(texture: string, frame: string, height: number): number {
    return height / Math.max(1, this.textures.getFrame(texture, frame).height);
  }

  /** Chute final do combo (o arremesso): explosão grande, fumaça, o "póu" e o contador final. */
  private onComboFinish(e: HitEvent): void {
    const holder = this.state.fighters[e.attacker];
    const view = holder ? this.views[holder.id] : undefined;
    const combo = holder ? CHARACTER_FX[holder.character]?.combo : undefined;
    if (!holder || !view || !combo) return;
    this.commands[holder.id]?.hit(e.combo ?? 0, true);
    const texture = characterTextureKey(holder.character);
    const h = toPx(holder.h);
    const x = toPx(e.x);
    const y = toPx(e.y);
    this.fx.spawn({
      texture,
      frame: combo.burst,
      x,
      y,
      life: 14,
      scale: this.fxScale(texture, combo.burst, h * 0.9),
      scaleEnd: this.fxScale(texture, combo.burst, h * 1.3),
    });
    combo.smoke.forEach((frame, i) => {
      this.fx.spawn({
        texture,
        frame,
        x: x + (Math.random() - 0.5) * 20,
        y: y + (Math.random() - 0.5) * 16,
        vx: holder.facing * (0.6 + i * 0.4),
        vy: -0.3 - Math.random() * 0.4,
        life: 26,
        scale: this.fxScale(texture, frame, h * 0.3),
        scaleEnd: this.fxScale(texture, frame, h * 0.55),
        alpha: 0.85,
      });
    });
    this.shake.add(0.25);
    if (combo.finishSound) playSfx(this, combo.finishSound);
  }

  /**
   * Golpe que passou pela aura invencível: estrelinha verde e o "plim", sem impacto
   * nenhum. Com `small`, o golpe pegou mais fraco (dano cortado pela aura): a mesma
   * estrelinha, menor, junto do impacto normal.
   */
  private onAuraPass(e: { victim: number; x: number; y: number }, small = false): void {
    const victim = this.state.fighters[e.victim];
    const view = this.views[e.victim];
    const aura = victim ? CHARACTER_FX[victim.character]?.aura : undefined;
    if (!victim || !view || !aura) return;
    const x = toPx(e.x);
    const y = toPx(e.y);
    const k = small ? 0.65 : 1;
    this.fx.spawn({
      texture: FX_TEXTURE.glow,
      x,
      y,
      life: 12,
      scale: 0.5 * k,
      scaleEnd: 1.3 * k,
      tint: aura.color,
      additive: true,
    });
    this.fx.spawn({
      texture: characterTextureKey(victim.character),
      frame: aura.sparkle,
      x,
      y,
      life: 16,
      scale: view.scale * 1.6 * k,
      scaleEnd: view.scale * 2.6 * k,
      spin: 0.08,
    });
    if (aura.passSound) playSfx(this, aura.passSound, small ? { volume: 0.6 } : undefined);
  }

  /** Quique do projétil (a bola do Igão): poeirinha e o "tum", cada vez mais baixo. */
  private onBounce(e: BounceEvent): void {
    // a poeirinha e o "tum" são da bola de quem sacou, mesmo devolvida
    const owner = this.state.fighters[e.shooter];
    const view = this.views[e.shooter];
    const bounce = owner ? CHARACTER_FX[owner.character]?.bounce : undefined;
    if (!owner || !view || !bounce) return;
    const total = characterOfFighter(owner).special?.move.projectile?.bounces ?? 1;
    // 1º quique = 1; o último fica com uns 40%
    const level = total > 1 ? 0.4 + (0.6 * e.bouncesLeft) / (total - 1) : 1;
    this.spawnDust(owner.character, view, bounce.dust, toPx(e.x), toPx(e.y), level);
    if (bounce.sound) playSfx(this, bounce.sound, { volume: level, detune: (level - 1) * 300 });
  }

  /** Poeirinha no chão em (x, y), para os dois lados, menor com `level` baixo. */
  private spawnDust(
    character: string,
    view: FighterView,
    frames: readonly string[],
    x: number,
    y: number,
    level: number,
  ): void {
    for (const side of [-1, 1] as const) {
      this.fx.spawn({
        texture: characterTextureKey(character),
        frame: frames[Math.floor(Math.random() * frames.length)] ?? '',
        x: x + side * 6,
        y: y + 1,
        vx: side * (0.5 + Math.random() * 0.6) * level,
        vy: -0.25,
        drag: 0.94,
        life: 22,
        scale: view.scale * 0.8 * level,
        scaleEnd: view.scale * 1.3 * level,
        originY: 0.85,
        alpha: 0.9,
        flipX: side === -1,
      });
    }
  }

  /** KO: explosão na borda da tela por onde saiu (desenhada no HUD, sem zoom). */
  private onKo(e: KoEvent): void {
    const b = getStage(this.state.stageId).blastZone;
    const blast = { x: toPx(b.x), y: toPx(b.y), w: toPx(b.w), h: toPx(b.h) };
    const x = toPx(e.x);
    const y = toPx(e.y);
    const view = this.cameras.main.worldView;
    const at = koEdgePoint(
      { x: view.x, y: view.y, w: view.width, h: view.height },
      VIEW.width,
      VIEW.height,
      x,
      y,
      exitDirection(blast, x, y),
    );
    if (this.scene.isActive('hud')) {
      (this.scene.get('hud') as HudScene).koBurst(at, fighterColor(this.state.fighters, e.fighter));
    }
    this.shake.add(KO_TRAUMA);
    playSfx(this, 'ko');
    const f = this.state.fighters[e.fighter];
    if (f) playKoVoice(this, characterOfFighter(f));
    if (this.focus === e.fighter) this.focus = null;
    if (this.state.phase === 'over' && !this.decisiveShown) {
      this.decisiveShown = true;
      this.slowMo.trigger(FINAL_KO_SLOWMO_MS, FINAL_KO_SLOWMO_SCALE);
    }
  }

  private onRespawn(id: number): void {
    const f = this.state.fighters[id];
    if (!f) return;
    spawnRespawnGlow(
      this.fx,
      toPx(f.x + f.w / 2),
      toPx(f.y + f.h / 2),
      fighterColor(this.state.fighters, id),
    );
    playSfx(this, 'respawn');
  }

  /** Som, poeira e lufadas das ações do lutador. */
  private onAction(id: number, action: CueName): void {
    const f = this.state.fighters[id];
    if (!f) return;
    const feetX = toPx(f.x + f.w / 2);
    const feetY = toPx(f.y + f.h);
    switch (action) {
      case 'JUMP':
        playSfx(this, 'jump');
        spawnDust(this.backFx, feetX, feetY, 4);
        break;
      case 'LAND':
        playSfx(this, 'land');
        spawnDust(this.backFx, feetX, feetY, 6);
        break;
      case 'DASH':
        playSfx(this, 'dash');
        spawnDust(this.backFx, feetX, feetY, 3, f.facing === 1 ? -1 : 1);
        break;
      case 'SWING':
        playSfx(this, 'swing', { detune: f.move === 'special' ? -300 : 0 });
        break;
      case 'TAUNT': {
        const taunt = characterOfFighter(f).taunt;
        if (taunt.voiceAt === 0) playVoice(this, taunt.sound, taunt.text);
        break;
      }
      case 'WALL_JUMP':
        playSfx(this, 'jump');
        spawnDust(
          this.backFx,
          feetX - f.facing * toPx(f.w / 2),
          toPx(f.y + f.h * 0.6),
          3,
          f.facing,
        );
        break;
      case 'AIR_JUMP':
        playSfx(this, 'air_jump');
        this.fx.spawn({
          texture: FX_TEXTURE.ring,
          x: feetX,
          y: feetY,
          life: 14,
          scale: 0.15,
          scaleEnd: 0.5,
          stretch: 1.6,
          alpha: 0.6,
        });
        break;
      case 'AIR_DODGE':
        playSfx(this, 'dodge');
        this.fx.spawn({
          texture: FX_TEXTURE.glow,
          x: feetX,
          y: toPx(f.y + f.h / 2),
          life: 12,
          scale: 2.4,
          scaleEnd: 1.2,
          alpha: 0.5,
          additive: true,
        });
        break;
      default:
        break;
    }
  }

  /** Rastro de fumaça (ou fogo) atrás de quem voa de um golpe forte. */
  private spawnTrails(): void {
    for (const f of this.state.fighters) {
      if (f.state !== 'hitstun' || f.hitstop > 0) continue;
      const kb = toPx(Math.hypot(f.kbx, f.kby));
      if (kb < TRAIL_MIN_KNOCKBACK) continue;
      const heat = Math.min((kb - TRAIL_MIN_KNOCKBACK) / 16, 1);
      const x = toPx(f.x + f.w / 2);
      const y = toPx(f.y + f.h / 2);
      const prev = this.prev[f.id] ?? f;
      // 2 por tick: o corpo anda muito entre um tick e outro
      spawnTrailPuff(this.backFx, x, y, heat);
      spawnTrailPuff(
        this.backFx,
        (x + toPx(prev.x + f.w / 2)) / 2,
        (y + toPx(prev.y + f.h / 2)) / 2,
        heat,
      );
    }
  }

  /** Posição do lutador em px, interpolada entre o tick anterior e o atual. */
  private renderRect(f: Fighter, alpha: number): Rect {
    const prev = this.prev[f.id] ?? f;
    let x = f.x;
    let y = f.y;
    if (Math.abs(f.x - prev.x) + Math.abs(f.y - prev.y) < TELEPORT_PX * SUBPX) {
      x = prev.x + (f.x - prev.x) * alpha;
      y = prev.y + (f.y - prev.y) * alpha;
    }
    return { x: toPx(x), y: toPx(y), w: toPx(f.w), h: toPx(f.h) };
  }

  private drawFighters(alpha: number): void {
    const g = this.overlayGfx;
    const d = this.debugGfx;
    const debug = this.registry.get(DEBUG_KEY) === true;
    g.clear();
    d.clear();
    if (debug) {
      // caixas de colisão do mapa
      d.lineStyle(2, STAGE_DEBUG_COLOR, 0.8);
      for (const s of getStage(this.state.stageId).solids) {
        if (s.kind === 'ramp') {
          // a rampa é a diagonal da caixa
          const [y0, y1] = s.up === -1 ? [s.y, s.y + s.h] : [s.y + s.h, s.y];
          d.lineBetween(toPx(s.x), toPx(y0), toPx(s.x + s.w), toPx(y1));
          continue;
        }
        d.strokeRect(toPx(s.x), toPx(s.y), toPx(s.w), toPx(s.h));
      }
    }
    for (const f of this.state.fighters) {
      const view = this.views[f.id];
      if (!view) continue;
      // sumido no teleporte que some: nem corpo, nem marcador, nem caixas
      const hidden = f.state === 'ko' || isVanished(f);
      view.setVisible(!hidden);
      const command = this.commands[f.id];
      const tag = this.nameTags[f.id];
      if (hidden) {
        tag?.setVisible(false);
        command?.clear();
        this.looseBalls[f.id]?.setVisible(false);
        this.markers[f.id] = null;
        continue;
      }
      const r = this.renderRect(f, alpha);
      // Desloca as caixas do sim para a posição interpolada.
      const dx = r.x - toPx(f.x);
      const dy = r.y - toPx(f.y);
      // Treme no congelamento do impacto.
      const shake =
        f.hitstop > 0 && f.state === 'hitstun' ? (this.state.tick % 2 === 0 ? 3 : -3) : 0;
      // Preso no combo: um tranco para trás a cada golpe (quem segura está na frente).
      const jolt =
        f.state === 'grabbed' && this.state.tick < (this.joltUntil[f.id] ?? 0) ? -f.facing * 3 : 0;

      view.setPose(fighterPose(f), r.x + r.w / 2 + shake + jolt, r.y + r.h, f.facing, f.grounded);
      if (command) {
        // comando em cima da cabeça; o contador atrás dele, para não cobrir o agarrado
        const top = r.y + r.h - view.height;
        command.draw(
          commandLook(f),
          r.x + r.w / 2,
          top - 34,
          f.facing,
          this.state.tick,
          r.x + r.w / 2 - f.facing * (r.w / 2 + 40),
          top + 18,
        );
      }
      this.drawAimLine(f, view);
      this.drawAura(f, view);
      this.drawLooseBall(f, view, r, alpha);
      // invencível pisca; levando golpe, pisca claro
      const blink = f.invulnTicks > 0 && Math.floor(this.state.tick / 4) % 2 === 0;
      view.setAlpha(Math.min(blink ? 0.35 : 1, quitAlpha(f)));
      const colored = this.colorFlash[f.id];
      if (colored && this.state.tick < colored.until) {
        // pisca na cor do contra-ataque: pintado inteiro e tingido, alternando
        const solid = Math.floor((colored.until - this.state.tick) / 2) % 2 === 0;
        if (solid) view.setFlash(colored.color);
        else view.setTint(colored.color);
      } else if (this.state.tick < (this.flashUntil[f.id] ?? 0)) {
        view.setFlash();
      } else {
        const hurt = f.state === 'hitstun' && Math.floor(f.stateTicks / 3) % 2 === 0;
        view.setTint(hurt ? 0xffb0b0 : 0xffffff);
      }

      this.drawBlockOutlines(f, r);
      // marcador do jogador em cima da cabeça
      const player = fighterColor(this.state.fighters, f.id);
      const mx = r.x + r.w / 2;
      const my = r.y + r.h - view.height - 8;
      g.fillStyle(player, 1);
      g.lineStyle(2, 0x111111, 0.6);
      g.fillTriangle(mx - 9, my - 12, mx + 9, my - 12, mx, my);
      g.strokeTriangle(mx - 9, my - 12, mx + 9, my - 12, mx, my);
      if (tag) this.placeNameTag(tag, f, mx, my - 14);
      this.markers[f.id] = { x: mx, y: my };

      if (!debug) continue;
      for (const box of activeHitboxes(f)) {
        const b = toRect(box, dx, dy);
        d.fillStyle(HITBOX_COLOR, 0.35);
        d.fillRect(b.x, b.y, b.w, b.h);
        d.lineStyle(2, HITBOX_COLOR, 1);
        d.strokeRect(b.x, b.y, b.w, b.h);
      }
      const h = toRect(hurtbox(f), dx, dy);
      d.lineStyle(2, f.invulnTicks > 0 ? HURTBOX_INVULN_COLOR : HURTBOX_COLOR, 1);
      d.strokeRect(h.x, h.y, h.w, h.h);
    }
    this.bombView.draw(
      this.state,
      this.views,
      (id) => this.markers[id] ?? null,
      g,
      alpha,
      this.camPos.zoom,
    );
  }

  /**
   * Nome (ou "P2") em cima do marcador, do mesmo tamanho na tela com qualquer
   * zoom. Some quando o balão da provocação ou o comando do agarrão ocupam o lugar.
   */
  private placeNameTag(tag: Phaser.GameObjects.Text, f: Fighter, x: number, y: number): void {
    const dummy = this.tutorial !== null && f.id === DUMMY;
    const covered =
      this.bubbles[f.id]?.visible === true || (this.commands[f.id] && commandLook(f) !== null);
    tag.setVisible(!dummy && !covered);
    if (!tag.visible) return;
    const text = playerTag(f.id, this.names[f.id]);
    if (tag.text !== text) tag.setText(text);
    tag.setScale(1 / this.camPos.zoom).setPosition(x, y);
  }

  /**
   * Blocos de especial que ainda não têm arte própria: contra-ataque (contorno
   * branco) e buff (contorno pulsando na cor secundária).
   */
  private drawBlockOutlines(f: Fighter, r: Rect): void {
    const g = this.overlayGfx;
    if (isCountering(f) && !CHARACTER_FX[f.character]?.counter) {
      g.lineStyle(4, 0xffffff, 0.9);
      g.strokeRect(r.x - 6, r.y - 6, r.w + 12, r.h + 12);
    }
    if (f.buffTicks > 0 && !CHARACTER_FX[f.character]?.aura) {
      const secondary = colorValue(characterOfFighter(f).colors.secondary);
      g.lineStyle(5, secondary, 0.35 + 0.25 * Math.sin(this.state.tick * 0.3));
      g.strokeRect(r.x - 7, r.y - 7, r.w + 14, r.h + 14);
    }
  }

  /** Efeitos do especial (fumaça, marca no chão, linhas de velocidade), a cada tick. */
  private spawnFx(): void {
    const t = this.state.tick;
    for (const f of this.state.fighters) {
      const view = this.views[f.id];
      const fx = CHARACTER_FX[f.character];
      if (view && fx) this.spawnPropFx(f, view, fx);
      if (view && fx?.tauntNotes) this.spawnTauntNotes(f, view, fx.tauntNotes);
      if (view && fx?.tauntCrumbs) this.spawnTauntCrumbs(f, view, fx.tauntCrumbs);
      if (view && fx?.dribble) this.spawnDribbleFx(f, view, fx.dribble);
      const move = f.state === 'attack' && f.move === 'special' ? currentMove(f) : null;
      const caught = move?.counter !== undefined && f.moveHits !== 0;
      const justCaught = caught && !this.lastCaught[f.id];
      this.lastCaught[f.id] = caught;
      if (view && fx?.summon) this.updateSummon(f, fx.summon, move);
      if (view && fx?.aura) this.spawnAuraFx(f, view, fx.aura, move);
      if (fx?.combo) this.stepCommand(f, fx.combo, move);
      if (!view || !fx || !move) continue;
      const frame = moveFrame(f);
      if (fx.counter && move.counter) this.spawnCounterFx(f, view, fx.counter, move, justCaught);
      if (fx.slam) this.spawnSlamFx(f, view, fx.slam, move, frame);
      if (fx.vanishSquares && teleportVanishes(move)) {
        this.spawnQuitFx(f, view, fx.vanishSquares, move, frame);
      }
      if (fx.muzzleFlash && frame === move.startup + 1) {
        const muzzle = view.propPoint('muzzle');
        this.fx.spawn({
          texture: characterTextureKey(f.character),
          frame: fx.muzzleFlash,
          x: muzzle?.x ?? toPx(f.x + f.w / 2) + f.facing * toPx(f.w),
          y: muzzle?.y ?? toPx(f.y + f.h * 0.3),
          originX: f.facing === 1 ? 0.05 : 0.95,
          flipX: f.facing === -1,
          life: 7,
          scale: view.scale * 0.55,
          scaleEnd: view.scale * 0.8,
        });
      }
      if (fx.shotSound && frame === move.startup + 1) playSfx(this, fx.shotSound);
      if (fx.serve && move.projectile && frame === move.startup + 1) {
        this.spawnServeBurst(f, view, fx.serve, move.projectile);
      }
      if (fx.aim?.glint && (frame === aimStart(move, fx.aim) || frame === move.startup - 6)) {
        this.spawnScopeGlint(f, view, fx.aim.glint);
      }
      const casing = fx.shellCasing;
      if (casing && frame === move.startup + move.active + casing.delay) {
        this.spawnCasing(f, view, casing);
      }
      const feetX = toPx(f.x + f.w / 2);
      const feetY = toPx(f.y + f.h);
      const w = toPx(f.w);
      const s = view.scale;

      if (frame <= move.startup) {
        if (frame === 1 && fx.chargeMark && f.grounded) {
          this.fx.spawn({
            texture: characterTextureKey(f.character),
            frame: fx.chargeMark,
            x: feetX - f.facing * w * 0.4,
            y: feetY,
            originX: f.facing === 1 ? 1 : 0,
            originY: 0.75,
            flipX: f.facing === -1,
            life: 70,
            scale: s * 0.7,
            alpha: 0.8,
          });
        }
        const puffs = fx.chargePuffs ?? [];
        if (puffs.length > 0 && t % 3 === 0) {
          this.fx.spawn({
            texture: characterTextureKey(f.character),
            frame: puffs[Math.floor(Math.random() * puffs.length)] ?? '',
            x: feetX - f.facing * (w / 2 + 6 + Math.random() * 10),
            y: feetY - 6 - Math.random() * 10,
            vx: -f.facing * (0.6 + Math.random() * 1.2),
            vy: -(0.3 + Math.random() * 0.6),
            life: 26,
            scale: s * 0.45,
            scaleEnd: s * 0.9,
            alpha: 0.95,
            flipX: f.facing === -1,
          });
        }
      } else if (isActiveFrame(move, frame)) {
        const streaks = fx.activeStreaks ?? [];
        if (streaks.length > 0 && t % 2 === 0) {
          this.fx.spawn({
            texture: characterTextureKey(f.character),
            frame: streaks[Math.floor(Math.random() * streaks.length)] ?? '',
            x: feetX - f.facing * (w / 2),
            y: feetY - toPx(f.h) * (0.25 + Math.random() * 0.5),
            originX: f.facing === 1 ? 1 : 0,
            vx: f.facing * 2,
            life: 10,
            scale: s * 0.55,
            alpha: 0.85,
            flipX: f.facing === -1,
          });
        }
      }
    }

    // fumacinha soltando dos projéteis
    for (const p of this.state.projectiles) {
      const owner = this.state.fighters.find((f) => f.id === p.shooter);
      const puffs = owner ? CHARACTER_FX[owner.character]?.projectile?.puffs : undefined;
      const view = owner ? this.views[owner.id] : undefined;
      if (!owner || !puffs || !view || t % 5 !== 0) continue;
      const side = p.vx < 0 ? -1 : 1;
      this.fx.spawn({
        texture: characterTextureKey(owner.character),
        frame: puffs[Math.floor(Math.random() * puffs.length)] ?? '',
        x: toPx(p.x + p.w / 2) - side * toPx(p.w) * 0.6,
        y: toPx(p.y),
        vy: -0.5,
        life: 22,
        scale: view.scale * 0.35,
        scaleEnd: view.scale * 0.55,
        alpha: 0.9,
        flipX: side === -1,
      });
    }
  }

  /**
   * Bola solta (o Igão): no especial, aparece na mão de trás e é jogada em arco até o
   * ponto onde o sim solta o projétil, no 1º frame ativo; na provocação, quica da mão
   * da frente até o chão e volta. Fora disso, escondida.
   */
  private drawLooseBall(f: Fighter, view: FighterView, r: Rect, alpha: number): void {
    const fx = CHARACTER_FX[f.character];
    const pos = fx ? this.looseBallAt(f, view, fx, r, alpha) : null;
    let img = this.looseBalls[f.id];
    if (!pos) {
      img?.setVisible(false);
      return;
    }
    const key = characterTextureKey(f.character);
    if (!img) {
      img = this.add.image(0, 0, key, pos.frame).setDepth(DEPTH.projectiles);
      this.looseBalls[f.id] = img;
    }
    img
      .setTexture(key, pos.frame)
      .setVisible(true)
      .setPosition(pos.x, pos.y)
      .setScale(view.scale)
      .setRotation(pos.rotation);
  }

  /** Onde a bola solta está agora (px de mundo), ou null se ela não está solta. */
  private looseBallAt(
    f: Fighter,
    view: FighterView,
    fx: CharacterFx,
    r: Rect,
    alpha: number,
  ): { frame: string; x: number; y: number; rotation: number } | null {
    const serve = fx.serve;
    const move = f.state === 'attack' && f.move === 'special' ? currentMove(f) : null;
    if (serve && move?.projectile) {
      const hit = move.startup + 1;
      const frame = moveFrame(f);
      if (frame >= hit) return null;
      const from = view.farHandPoint();
      if (!from) return null;
      const t = Math.min(frame - 1 + alpha, hit - 1);
      const u = Math.max(0, (t - serve.from) / (hit - 1 - serve.from));
      if (u <= 0) return { frame: serve.ball, x: from.x, y: from.y, rotation: 0 };
      const to = serveSpawn(f, move.projectile, r);
      return {
        frame: serve.ball,
        x: from.x + (to.x - from.x) * u,
        y: from.y + (to.y - from.y) * u - serve.peak * 4 * u * (1 - u),
        rotation: f.facing * u * 2.5,
      };
    }
    const dribble = fx.dribble;
    if (dribble && f.state === 'taunt') {
      const t = f.stateTicks + alpha;
      const span = dribble.bounces.find(([a, b]) => t >= a && t <= b);
      const hand = span ? view.handPoint() : null;
      if (!span || !hand) return null;
      const [a, b] = span;
      const u = (t - a) / (b - a);
      // cai acelerando até o chão e sobe freando de volta para a mão
      const k = u < 0.5 ? (u / 0.5) ** 2 : ((1 - u) / 0.5) ** 2;
      const ball = this.textures.getFrame(characterTextureKey(f.character), dribble.ball);
      const ground = r.y + r.h - (view.scale * ball.height) / 2;
      return {
        frame: dribble.ball,
        x: hand.x,
        y: hand.y + (ground - hand.y) * k,
        rotation: f.facing * u * 3,
      };
    }
    return null;
  }

  /** A batida do saque: estouro no ponto onde a bola sai e o "pá!". */
  private spawnServeBurst(
    f: Fighter,
    view: FighterView,
    serve: NonNullable<CharacterFx['serve']>,
    shot: NonNullable<MoveDef['projectile']>,
  ): void {
    const at = serveSpawn(f, shot, this.renderRect(f, 1));
    this.fx.spawn({
      texture: characterTextureKey(f.character),
      frame: serve.burst,
      x: at.x,
      y: at.y,
      life: 9,
      scale: view.scale * 0.35,
      scaleEnd: view.scale * 0.6,
      rotation: Math.random() * 0.6,
    });
    if (serve.sound) playSfx(this, serve.sound);
  }

  /** Provocação: o "tum" e a poeirinha quando a bola bate no chão, no meio de cada trecho. */
  private spawnDribbleFx(
    f: Fighter,
    view: FighterView,
    dribble: NonNullable<CharacterFx['dribble']>,
  ): void {
    if (f.state !== 'taunt') return;
    const span = dribble.bounces.find(([a, b]) => f.stateTicks === Math.round((a + b) / 2));
    const hand = span ? view.handPoint() : null;
    if (!hand) return;
    if (dribble.dust) {
      this.spawnDust(f.character, view, dribble.dust, hand.x, toPx(f.y + f.h), 0.6);
    }
    if (dribble.sound) playSfx(this, dribble.sound, { volume: 0.7 });
  }

  /** Projétil com a arte de quem soltou (o frango), girando; elipse se não tiver arte. */
  private drawProjectiles(alpha: number): void {
    const g = this.overlayGfx;
    this.state.projectiles.forEach((p, i) => {
      // a arte é a de quem soltou, mesmo depois de devolvido pelo contra-ataque
      const owner = this.state.fighters.find((f) => f.id === p.shooter);
      const art = owner ? CHARACTER_FX[owner.character]?.projectile : undefined;
      const view = owner ? this.views[owner.id] : undefined;
      // devolvido por quem tem cor de contra-ataque: pintado dela até sumir
      const holder = p.owner === p.shooter ? undefined : this.state.fighters[p.owner];
      const reflectColor = holder ? CHARACTER_FX[holder.character]?.counter?.color : undefined;
      // interpola voltando a velocidade do último tick
      const x = toPx(p.x - p.vx * (1 - alpha));
      const y = toPx(p.y - p.vy * (1 - alpha));
      const w = toPx(p.w);
      const h = toPx(p.h);
      const side = p.vx < 0 ? -1 : p.vx > 0 ? 1 : p.facing;
      if (!owner || !art || !view) {
        drawEllipseProjectile(g, x, y, w, h);
        return;
      }
      const key = characterTextureKey(owner.character);
      const frame = art.frames[Math.floor(this.state.tick / 4) % art.frames.length] ?? '';
      let img = this.projectileImages[i];
      if (!img) {
        img = this.add.image(0, 0, key, frame).setDepth(DEPTH.projectiles);
        this.projectileImages[i] = img;
      }
      img.setTexture(key, frame).setVisible(true);
      if (reflectColor === undefined) img.clearTint();
      else img.setTintFill(reflectColor);
      img
        .setPosition(x + w / 2, y + h / 2)
        .setScale(view.scale * (art.scale ?? 0.85))
        .setFlipX(side === -1)
        // rolando: gira pela distância andada (o raio é metade da caixa)
        .setRotation(art.spin ? (x + w / 2) / (w / 2) : 0);
      const firstFlight =
        p.bounces >= (characterOfFighter(owner).special?.move.projectile?.bounces ?? 0);
      if (art.trailUntilBounce && !firstFlight) {
        this.projectileTrails[i]?.setVisible(false);
      } else if (art.trail) {
        let trail = this.projectileTrails[i];
        if (!trail) {
          trail = this.add.image(0, 0, key, art.trail).setDepth(DEPTH.projectiles - 1);
          this.projectileTrails[i] = trail;
        }
        trail
          .setTexture(key, art.trail)
          .setVisible(true)
          .setOrigin(side === 1 ? 1 : 0, 0.5)
          .setPosition(x + w / 2 - side * w * 0.45, y + h / 2)
          .setScale(view.scale * 0.6)
          .setFlipX(side === -1)
          .setRotation(art.trailUntilBounce ? Math.atan2(p.vy, Math.abs(p.vx)) * side : 0)
          .setAlpha(0.8);
        if (reflectColor === undefined) trail.clearTint();
        else trail.setTint(reflectColor);
      }
    });
    // esconde as imagens que sobraram (projéteis que sumiram)
    for (let i = this.state.projectiles.length; i < this.projectileImages.length; i++) {
      this.projectileImages[i]?.setVisible(false);
      this.projectileTrails[i]?.setVisible(false);
    }
  }

  /**
   * Silent quit: o corpo se desfaz em quadradinhos no startup, some com um "plim" no
   * 1º frame ativo e, no fim do sumiço, os quadradinhos se juntam onde ele volta.
   */
  private spawnQuitFx(
    f: Fighter,
    view: FighterView,
    squares: readonly string[],
    move: MoveDef,
    frame: number,
  ): void {
    const key = characterTextureKey(f.character);
    const cx = toPx(f.x + f.w / 2);
    const cy = toPx(f.y + f.h / 2);
    const w = toPx(f.w);
    const h = toPx(f.h);
    const s = view.scale;
    const pick = () => squares[Math.floor(Math.random() * squares.length)] ?? '';
    if (frame <= move.startup) {
      // desfazendo: quadradinhos soltam do corpo e sobem
      if (frame % 2 === 0) {
        this.fx.spawn({
          texture: key,
          frame: pick(),
          x: cx + (Math.random() - 0.5) * w,
          y: cy + (Math.random() - 0.5) * h,
          vx: (Math.random() - 0.5) * 0.8,
          vy: -0.6 - Math.random(),
          life: 18,
          scale: s * 1.1,
          scaleEnd: s * 0.4,
        });
      }
    } else if (frame === move.startup + 1) {
      playSfx(this, 'vanish');
      for (let i = 0; i < 16; i++) {
        const ox = (Math.random() - 0.5) * w;
        const oy = (Math.random() - 0.5) * h;
        this.fx.spawn({
          texture: key,
          frame: pick(),
          x: cx + ox,
          y: cy + oy,
          vx: ox * 0.08 + (Math.random() - 0.5),
          vy: oy * 0.05 - 1 - Math.random() * 1.5,
          drag: 0.94,
          life: 26 + Math.random() * 10,
          scale: s * 1.4,
          scaleEnd: s * 0.4,
          rotation: Math.random(),
          spin: (Math.random() - 0.5) * 0.2,
        });
      }
    } else if (frame === move.startup + move.active + 1) {
      // já está no lugar novo: os quadradinhos vêm de fora e se juntam no corpo
      playSfx(this, 'appear');
      const life = 10;
      for (let i = 0; i < 16; i++) {
        const a = (i / 16) * Math.PI * 2;
        const r = 30 + Math.random() * 25;
        const ox = Math.cos(a) * r * 0.8;
        const oy = Math.sin(a) * r;
        this.fx.spawn({
          texture: key,
          frame: pick(),
          x: cx + ox,
          y: cy + oy,
          vx: -ox / life,
          vy: -oy / life,
          life,
          scale: s * 0.6,
          scaleEnd: s * 1.3,
        });
      }
    }
  }

  /** Notas musicais saindo da boca do trompete, no tempo da fanfarra da provocação. */
  private spawnTauntNotes(
    f: Fighter,
    view: FighterView,
    notes: NonNullable<CharacterFx['tauntNotes']>,
  ): void {
    if (f.state !== 'taunt') return;
    const i = notes.ticks.indexOf(f.stateTicks - characterOfFighter(f).taunt.voiceAt);
    const bell = i >= 0 ? view.handPoint('bell') : null;
    if (!bell) return;
    this.fx.spawn({
      texture: characterTextureKey(f.character),
      frame: notes.frames[i % notes.frames.length] ?? '',
      x: bell.x,
      y: bell.y - 4,
      vx: f.facing * (0.9 + Math.random() * 0.5),
      vy: -0.9 - Math.random() * 0.4,
      drag: 0.985,
      life: 50,
      scale: view.scale * 0.7,
      scaleEnd: view.scale * 0.9,
      rotation: (Math.random() - 0.5) * 0.4,
      spin: (Math.random() - 0.5) * 0.02,
    });
  }

  /** Migalhas caindo do biscoito (socket `biscuit` da mão) na mordida da provocação. */
  private spawnTauntCrumbs(
    f: Fighter,
    view: FighterView,
    crumbs: NonNullable<CharacterFx['tauntCrumbs']>,
  ): void {
    if (f.state !== 'taunt' || f.stateTicks !== crumbs.at) return;
    const biscuit = view.handPoint('biscuit');
    if (!biscuit) return;
    crumbs.frames.forEach((frame, i) => {
      this.fx.spawn({
        texture: characterTextureKey(f.character),
        frame,
        x: biscuit.x + (Math.random() - 0.5) * 6,
        y: biscuit.y + 2,
        vx: f.facing * (0.4 + i * 0.35) + (Math.random() - 0.5) * 0.6,
        vy: -0.8 - Math.random() * 0.8,
        gravity: 0.22,
        life: 30,
        scale: view.scale * 0.8,
        rotation: Math.random() * Math.PI,
        spin: (Math.random() - 0.5) * 0.3,
      });
    });
  }

  /**
   * Pancada no chão (`slam` do personagem): o brilho no rolo lá em cima e, no 1º
   * frame ativo, a farinha para os dois lados, as migalhas, o tremor e o "póf".
   */
  private spawnSlamFx(
    f: Fighter,
    view: FighterView,
    slam: NonNullable<CharacterFx['slam']>,
    move: MoveDef,
    frame: number,
  ): void {
    const repeated = this.lastSpecialFrame[f.id] === frame;
    this.lastSpecialFrame[f.id] = frame;
    if (repeated) return;
    const texture = characterTextureKey(f.character);
    const s = view.scale;
    if (slam.shine && frame === move.startup - 4) {
      const shine = view.propPoint('shine');
      if (shine) {
        // um pouco à frente e acima do rolo: o marcador do jogador fica em cima da cabeça
        this.fx.spawn({
          texture,
          frame: slam.shine,
          x: shine.x + f.facing * 12,
          y: shine.y - 8,
          life: 18,
          scale: s * 2.6,
          scaleEnd: s * 4.4,
          spin: 0.14,
        });
      }
    }
    if (frame !== move.startup + 1) return;
    const pin = view.propPoint('middle');
    const x = pin?.x ?? toPx(f.x + f.w / 2);
    const y = f.grounded ? toPx(f.y + f.h) - 4 : (pin?.y ?? toPx(f.y + f.h * 0.6));
    // a nuvem grande sobe atrás dele; as menores correm pelo chão para os dois lados
    this.backFx.spawn({
      texture,
      frame: slam.cloud,
      x,
      y: y - 14,
      vy: -0.7,
      drag: 0.95,
      life: 34,
      scale: s * 1.8,
      scaleEnd: s * 3.4,
      alpha: 0.85,
    });
    for (const side of [-1, 1] as const) {
      for (let i = 0; i < 3; i++) {
        this.fx.spawn({
          texture,
          frame: slam.cloud,
          x: x + side * (8 + i * 22),
          y: y - 6 - Math.random() * 8,
          vx: side * (1.4 + i * 0.9),
          vy: -0.25 - Math.random() * 0.4,
          drag: 0.93,
          life: 32 + i * 4,
          scale: s * (2 - i * 0.3),
          scaleEnd: s * (3.2 - i * 0.4),
          alpha: 0.95,
          flipX: side === -1,
          rotation: (Math.random() - 0.5) * 0.3,
        });
      }
    }
    for (let i = 0; i < 9; i++) {
      const side = i % 2 === 0 ? -1 : 1;
      this.fx.spawn({
        texture,
        frame: slam.crumbs[i % slam.crumbs.length] ?? '',
        x: x + (Math.random() - 0.5) * 30,
        y: y - 8,
        vx: side * (1 + Math.random() * 3),
        vy: -3.2 - Math.random() * 2.6,
        gravity: 0.32,
        life: 40,
        scale: s * (1.3 + Math.random() * 0.5),
        rotation: Math.random() * Math.PI,
        spin: (Math.random() - 0.5) * 0.4,
      });
    }
    this.shake.add(slam.trauma);
    if (slam.sound) playSfx(this, slam.sound);
  }

  /**
   * Bonequinho do especial (`summon`), a cada tick: surge piscando no ponto da área no
   * 1º frame, bate no 1º frame ativo e some piscando no meio do recovery. Se o dono
   * sai do especial (apanhou), some na hora, com as linhas de varredura.
   */
  private updateSummon(
    f: Fighter,
    summon: NonNullable<CharacterFx['summon']>,
    move: MoveDef | null,
  ): void {
    const texture = characterTextureKey(f.character);
    let img = this.summons[f.id];
    const box = move?.hitboxes[0]?.boxes[0];
    if (!move || !box) {
      this.summonFrame[f.id] = 0;
      if (img?.visible) {
        this.spawnScanlines(f, img, summon, false);
        img.setVisible(false);
      }
      return;
    }
    if (!img) {
      img = this.add.image(0, 0, texture, summon.stand).setDepth(DEPTH.fx - 1);
      this.summons[f.id] = img;
    }
    const frame = moveFrame(f);
    const fresh = frame !== this.summonFrame[f.id];
    this.summonFrame[f.id] = frame;
    const hitAt = move.startup + 1;
    const goneAt = move.startup + move.active + Math.round(move.recovery * 0.4);
    const end = goneAt + 6;
    if (fresh && frame === 1) {
      const strikes = summon.strikes;
      this.summonStrike[f.id] = strikes[Math.floor(Math.random() * strikes.length)] ?? summon.stand;
    }
    const name = frame >= hitAt ? (this.summonStrike[f.id] ?? summon.stand) : summon.stand;
    if (img.frame.name !== name) img.setFrame(name);
    const anchors = img.frame.customData as { anchors?: { pivot?: [number, number] } };
    const pivot = anchors.anchors?.pivot;
    const flip = f.facing === -1;
    const ox = pivot ? pivot[0] / img.frame.width : 0.5;
    img.setOrigin(flip ? 1 - ox : ox, pivot ? pivot[1] / img.frame.height : 1);
    img.setFlipX(flip);
    const standH = this.textures.getFrame(texture, summon.stand).height;
    img.setScale((toPx(f.h) * summon.height) / standH);
    img.setPosition(
      toPx(f.x + f.w / 2) + f.facing * toPx(box.x),
      toPx(f.y + f.h / 2 + box.y + box.h / 2),
    );
    // pisca ao surgir e ao sumir
    const blink = (frame <= 6 || frame > goneAt) && frame % 2 === 0;
    img.setVisible(frame <= end && !blink);
    if (!fresh) return;
    if (frame === 1) {
      this.spawnScanlines(f, img, summon, true);
      if (summon.spawnSound) playSfx(this, summon.spawnSound);
    }
    if (frame === hitAt) {
      const h = img.displayHeight;
      this.fx.spawn({
        texture,
        frame: summon.spark,
        x: img.x + f.facing * h * 0.42,
        y: img.y - h * 0.6,
        life: 10,
        scale: (h * 0.45) / this.textures.getFrame(texture, summon.spark).height,
        scaleEnd: (h * 0.7) / this.textures.getFrame(texture, summon.spark).height,
      });
      if (summon.hitSound) playSfx(this, summon.hitSound);
    }
    if (frame === goneAt + 1) {
      this.spawnScanlines(f, img, summon, false);
      if (summon.despawnSound) playSfx(this, summon.despawnSound);
    }
  }

  /** Linhas de varredura sobre o bonequinho: abrindo (surgiu) ou fechando (sumiu). */
  private spawnScanlines(
    f: Fighter,
    img: Phaser.GameObjects.Image,
    summon: NonNullable<CharacterFx['summon']>,
    opening: boolean,
  ): void {
    const texture = characterTextureKey(f.character);
    const h = toPx(f.h) * summon.height;
    const lines = summon.scanlines;
    lines.forEach((frame, i) => {
      const w = this.textures.getFrame(texture, frame).width;
      const wide = (h * 0.9) / w;
      this.fx.spawn({
        texture,
        frame,
        x: img.x - f.facing * h * 0.05,
        y: img.y - h * ((i + 0.5) / lines.length),
        vy: opening ? -0.6 : 0.6,
        life: 12,
        scale: opening ? wide * 0.4 : wide,
        scaleEnd: opening ? wide : wide * 0.2,
        stretch: 1,
        tint: i % 2 === 0 ? 0xffffff : colorValue(characterOfFighter(f).colors.secondary),
        additive: true,
      });
    });
  }

  /** Brilho na luneta (socket `scope` da arma na mão): o aviso de que a mira começou. */
  private spawnScopeGlint(f: Fighter, view: FighterView, frame: string): void {
    const scope = view.propPoint('scope');
    if (!scope) return;
    this.fx.spawn({
      texture: characterTextureKey(f.character),
      frame,
      x: scope.x,
      y: scope.y,
      life: 14,
      scale: view.scale * 0.5,
      scaleEnd: view.scale * 1.1,
      spin: 0.12,
      additive: true,
    });
  }

  /** Cápsula saltando do ferrolho (socket `bolt`) para trás e para cima, girando. */
  private spawnCasing(
    f: Fighter,
    view: FighterView,
    casing: NonNullable<CharacterFx['shellCasing']>,
  ): void {
    const bolt = view.propPoint('bolt');
    if (!bolt) return;
    this.fx.spawn({
      texture: characterTextureKey(f.character),
      frame: casing.frame,
      x: bolt.x,
      y: bolt.y,
      vx: -f.facing * (1.6 + Math.random() * 0.8),
      vy: -3.2 - Math.random() * 0.8,
      gravity: 0.32,
      life: 34,
      scale: view.scale * 0.45,
      rotation: Math.random() * Math.PI,
      spin: -f.facing * 0.45,
      flipX: f.facing === -1,
    });
    if (casing.sound) playSfx(this, casing.sound);
  }

  /**
   * Linha de mira do especial (`aim` do personagem): sai da boca da arma na direção
   * do cano, cada vez mais forte até o tiro, piscando nos últimos frames.
   */
  private drawAimLine(f: Fighter, view: FighterView): void {
    const aim = CHARACTER_FX[f.character]?.aim;
    const move = aim && f.state === 'attack' && f.move === 'special' ? currentMove(f) : null;
    if (!aim || !move) return;
    const frame = moveFrame(f);
    const start = aimStart(move, aim);
    if (frame < start || frame > move.startup) return;
    // direção do cano: do cabo (pivô) para a ponta da peça, não para a boca (que fica
    // acima do cabo)
    const muzzle = view.propPoint('muzzle');
    const grip = view.propPoint('pivot');
    const tip = view.propPoint('tip');
    if (!muzzle || !grip || !tip) return;
    const dx = tip.x - grip.x;
    const dy = tip.y - grip.y;
    const len = Math.hypot(dx, dy) || 1;
    const reach = 1600;
    const k = (frame - start) / Math.max(1, move.startup - start);
    const blink = move.startup - frame < 6 && frame % 2 === 0;
    const alpha = blink ? 1 : 0.3 + 0.6 * k;
    const x2 = muzzle.x + (dx / len) * reach;
    const y2 = muzzle.y + (dy / len) * reach;
    // traço claro com contorno de tinta: lê no céu do pôr do sol e no fundo escuro
    const g = this.overlayGfx;
    g.lineStyle(blink ? 5 : 4, AIM_INK, alpha * 0.45);
    g.lineBetween(muzzle.x, muzzle.y, x2, y2);
    g.lineStyle(blink ? 2.5 : 1.5, aim.color, alpha);
    g.lineBetween(muzzle.x, muzzle.y, x2, y2);
  }

  /**
   * Contra-ataque (`counter` do personagem): anéis subindo pelo corpo enquanto a
   * janela está aberta e, quando pega alguém, o brilho perto da cabeça.
   */
  private spawnCounterFx(
    f: Fighter,
    view: FighterView,
    fx: NonNullable<CharacterFx['counter']>,
    move: MoveDef,
    justCaught: boolean,
  ): void {
    const texture = characterTextureKey(f.character);
    const feetX = toPx(f.x + f.w / 2);
    const feetY = toPx(f.y + f.h);
    const h = toPx(f.h);
    const s = view.scale;
    if (isCountering(f) && (moveFrame(f) - move.startup) % 7 === 1) {
      this.fx.spawn({
        texture,
        frame: fx.glow,
        x: feetX,
        y: feetY - 4,
        vy: -h / 20,
        life: 20,
        scale: s * 1.1,
        scaleEnd: s * 0.75,
        alpha: 0.95,
        ...(fx.color !== undefined && { tint: fx.color }),
      });
    }
    if (justCaught && fx.ding) {
      this.fx.spawn({
        texture,
        frame: fx.ding,
        // acima da cabeça, para o lado de trás: não some no clarão do acerto
        x: feetX - f.facing * toPx(f.w) * 0.25,
        y: feetY - h - 14,
        vy: -0.5,
        life: 28,
        scale: s * 0.55,
        scaleEnd: s * 0.95,
        spin: f.facing * 0.06,
      });
    }
  }

  /**
   * O contra-ataque pegou (golpe ou projétil) e o personagem tem `counter.color`: um
   * clarão grande e um anel de onda de choque abrindo, dessa cor, no ponto do contato
   * (`x`/`y` em px de mundo), e quem contra-atacou pisca nessa cor.
   */
  private spawnCounterFlash(counterer: Fighter, x: number, y: number): void {
    const color = CHARACTER_FX[counterer.character]?.counter?.color;
    if (color === undefined) return;
    const h = toPx(counterer.h);
    this.fx.spawn({
      texture: FX_TEXTURE.glow,
      x,
      y,
      life: 18,
      scale: (h * 1.6) / 64,
      scaleEnd: (h * 3) / 64,
      tint: color,
      additive: true,
    });
    this.fx.spawn({
      texture: FX_TEXTURE.glow,
      x,
      y,
      life: 10,
      scale: (h * 0.8) / 64,
      scaleEnd: (h * 1.4) / 64,
      additive: true,
    });
    this.fx.spawn({
      texture: FX_TEXTURE.ring,
      x,
      y,
      life: 20,
      scale: (h * 0.4) / 128,
      scaleEnd: (h * 3.2) / 128,
      tint: color,
      additive: true,
    });
    this.colorFlash[counterer.id] = { until: this.state.tick + COUNTER_FLASH_TICKS, color };
  }

  /** Projétil devolvido pelo contra-ataque: o clarão e o som do contra-ataque. */
  private onReflect(e: ReflectEvent): void {
    const counterer = this.state.fighters[e.fighter];
    if (!counterer) return;
    this.spawnCounterFlash(counterer, toPx(e.x), toPx(e.y));
    this.shake.add(0.3);
    playSfx(this, 'counter');
  }

  /** Golpe devolvido pelo contra-ataque: estalo e linhas de impacto no ponto do acerto. */
  private spawnCounterHitFx(e: HitEvent): void {
    const counterer = this.state.fighters[e.attacker];
    const victim = this.state.fighters[e.victim];
    const fx = counterer ? CHARACTER_FX[counterer.character]?.counter : undefined;
    const view = this.views[e.attacker];
    if (!counterer || !victim || !fx || !view) return;
    const texture = characterTextureKey(counterer.character);
    const x = toPx(e.x);
    const y = toPx(e.y);
    const s = view.scale;
    this.spawnCounterFlash(counterer, x, y);
    if (fx.color !== undefined) {
      // quem levou o golpe devolvido pisca na cor do contra-ataque, não no branco
      this.colorFlash[victim.id] = {
        until: this.state.tick + COUNTER_FLASH_TICKS,
        color: fx.color,
      };
    }
    if (fx.burst) {
      this.fx.spawn({
        texture,
        frame: fx.burst,
        x,
        y,
        life: 14,
        scale: s * 0.3,
        scaleEnd: s * 0.55,
      });
    }
    if (fx.lines) {
      const away = victim.kbx < 0 ? -1 : 1;
      this.fx.spawn({
        texture,
        frame: fx.lines,
        x: x + away * 10,
        y: y - 6,
        vx: away * 2.5,
        vy: -1.2,
        life: 12,
        scale: s * 0.45,
        flipX: away === -1,
      });
    }
    if (fx.sound) playSfx(this, fx.sound);
  }

  /**
   * Aura (`aura` do personagem), a cada quadro desenhado: o brilho atrás do boneco
   * enquanto o buff dura (piscando no fim) e a brasa na ponta do palheiro na mão.
   */
  private drawAura(f: Fighter, view: FighterView): void {
    const aura = CHARACTER_FX[f.character]?.aura;
    if (!aura) return;
    const on = hasBuff(f);
    const blinkOff = f.buffTicks <= aura.blinkTicks && Math.floor(f.buffTicks / 4) % 2 === 0;
    const pulse = 0.5 + 0.5 * Math.sin(this.state.tick * 0.22);
    view.setAura(aura.color, on && !blinkOff ? pulse : null);
    const ember = view.handSocket('ember');
    if (!ember) return;
    const g = this.overlayGfx;
    const inhaling = this.isInhaling(f, aura);
    const flicker = 0.75 + 0.25 * Math.sin(this.state.tick * 1.7);
    const r = view.scale * 4 * (inhaling ? 1.4 : 1) * flicker;
    g.fillStyle(aura.emberColor, inhaling ? 0.45 : 0.25);
    g.fillCircle(ember.x, ember.y, r * 2.2);
    g.fillStyle(aura.emberColor, 1);
    g.fillCircle(ember.x, ember.y, r);
    g.fillStyle(0xffe2a8, 1);
    g.fillCircle(ember.x, ember.y, r * 0.45);
  }

  /** No meio da tragada (`aura.inhale`, fração do startup do especial). */
  private isInhaling(f: Fighter, aura: NonNullable<CharacterFx['aura']>): boolean {
    const move = f.state === 'attack' && f.move === 'special' ? currentMove(f) : null;
    if (!move) return false;
    const k = moveFrame(f) / move.startup;
    return k >= aura.inhale.from && k <= aura.inhale.to;
  }

  /**
   * Tragada e aura (`aura` do personagem), a cada tick: fumacinha da brasa, o som da
   * tragada, a baforada no 1º frame ativo, os fiapos subindo com a aura ligada e o
   * palheiro caindo quando a mão o solta.
   */
  private spawnAuraFx(
    f: Fighter,
    view: FighterView,
    aura: NonNullable<CharacterFx['aura']>,
    move: MoveDef | null,
  ): void {
    const texture = characterTextureKey(f.character);
    const s = view.scale;
    const t = this.state.tick;
    const ember = view.handSocket('ember');
    const held = this.lastHeldCig[f.id] ?? false;
    this.lastHeldCig[f.id] = ember !== null;
    if (held && !ember) {
      // soltou o palheiro: cai girando para a frente
      const hand = view.handPoint();
      if (hand) {
        this.fx.spawn({
          texture,
          frame: aura.cig,
          x: hand.x,
          y: hand.y,
          vx: f.facing * (1.2 + Math.random()),
          vy: -2.6,
          gravity: 0.28,
          spin: f.facing * 0.35,
          life: 40,
          scale: s * 0.7,
          flipX: f.facing === -1,
        });
      }
    }
    if (ember && t % (this.isInhaling(f, aura) ? 4 : 9) === 0) {
      this.fx.spawn({
        texture,
        frame: aura.smoke[0] ?? '',
        x: ember.x,
        y: ember.y - 2,
        vx: (Math.random() - 0.5) * 0.4,
        vy: -0.5 - Math.random() * 0.3,
        life: 30,
        scale: s * 0.6,
        scaleEnd: s * 1.2,
        alpha: 0.55,
      });
    }
    if (hasBuff(f) && t % 4 === 0) this.spawnAuraWisp(f, view, aura);

    const frame = move ? moveFrame(f) : 0;
    const fresh = frame !== this.auraFrame[f.id];
    this.auraFrame[f.id] = frame;
    if (!move || !fresh) return;
    if (aura.dragSound && frame === Math.ceil(move.startup * aura.inhale.from)) {
      playSfx(this, aura.dragSound);
    }
    if (frame === move.startup + 1) this.spawnExhale(f, view, aura);
  }

  /** Baforada: fumaça da boca e uma nuvem verde que se espalha em volta do corpo. */
  private spawnExhale(f: Fighter, view: FighterView, aura: NonNullable<CharacterFx['aura']>): void {
    const texture = characterTextureKey(f.character);
    const s = view.scale;
    const mouth = view.headPoint('mouth');
    const cx = toPx(f.x + f.w / 2);
    const cy = toPx(f.y + f.h / 2);
    if (mouth) {
      for (let i = 0; i < 3; i++) {
        this.fx.spawn({
          texture,
          frame: aura.smoke[i % aura.smoke.length] ?? '',
          x: mouth.x + f.facing * 4,
          y: mouth.y,
          vx: f.facing * (0.5 + i * 0.3),
          vy: -1 - i * 0.3,
          drag: 0.94,
          life: 26,
          scale: s * 0.6,
          scaleEnd: s * 1.6,
          alpha: 0.6,
          tint: aura.color,
        });
      }
    }
    const n = 10;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      (i % 2 === 0 ? this.fx : this.backFx).spawn({
        texture,
        frame: aura.smoke[i % aura.smoke.length] ?? '',
        x: cx + Math.cos(a) * toPx(f.w) * 0.3,
        y: cy + Math.sin(a) * toPx(f.h) * 0.35,
        vx: Math.cos(a) * 2.2,
        vy: Math.sin(a) * 1.6 - 0.3,
        drag: 0.9,
        life: 36,
        scale: s * 1.2,
        scaleEnd: s * 2.6,
        alpha: 0.75,
        tint: aura.color,
      });
    }
    if (aura.exhaleSound) playSfx(this, aura.exhaleSound);
  }

  /** Um fiapo de fumaça verde subindo em volta do corpo, na frente ou atrás. */
  private spawnAuraWisp(
    f: Fighter,
    view: FighterView,
    aura: NonNullable<CharacterFx['aura']>,
  ): void {
    const s = view.scale;
    const side = Math.random() < 0.5 ? -1 : 1;
    const layer = Math.random() < 0.7 ? this.fx : this.backFx;
    layer.spawn({
      texture: characterTextureKey(f.character),
      frame: aura.wisps[Math.floor(Math.random() * aura.wisps.length)] ?? '',
      x: toPx(f.x + f.w / 2) + side * toPx(f.w) * (0.35 + Math.random() * 0.4),
      y: toPx(f.y + f.h) - toPx(f.h) * (0.15 + Math.random() * 0.6),
      vx: -side * 0.15,
      vy: -0.9 - Math.random() * 0.4,
      life: 36,
      scale: s * 1.1,
      scaleEnd: s * 1.4,
      alpha: 1,
      flipX: side === -1,
    });
  }

  /** Fumacinha na mão quando a peça segurada (a arma, o trompete) aparece ou some. */
  private spawnPropFx(f: Fighter, view: FighterView, fx: CharacterFx): void {
    const pose = fighterPose(f);
    const tauntHand = fx.heldInTauntHand === true && pose.handNear === 'taunt';
    const prop = pose.prop ?? (tauntHand ? 'hand_taunt' : null);
    const before = this.lastProps[f.id] ?? null;
    this.lastProps[f.id] = prop;
    const puffs = fx.propPuffs ?? [];
    if (prop === before || puffs.length === 0) return;
    const quiet = fx.quietProps ?? [];
    if (quiet.includes(prop ?? '') || quiet.includes(before ?? '')) return;
    const hand = view.handPoint();
    if (!hand) return;
    puffs.forEach((frame, i) => {
      this.fx.spawn({
        texture: characterTextureKey(f.character),
        frame,
        x: hand.x + (Math.random() - 0.5) * 14,
        y: hand.y + (Math.random() - 0.5) * 10,
        vx: (Math.random() - 0.5) * 1.2,
        vy: -0.4 - i * 0.2,
        life: 22,
        scale: view.scale * 0.5,
        scaleEnd: view.scale * 0.9,
        alpha: 0.9,
      });
    });
  }

  /**
   * Comando do agarrão com combo, a cada tick: o "buzz" quando a janela do agarrão
   * passa sem pegar ninguém, e o contador some se o combo cair no meio (quem segurava
   * apanhou).
   */
  private stepCommand(
    f: Fighter,
    combo: NonNullable<CharacterFx['combo']>,
    move: MoveDef | null,
  ): void {
    const command = this.commands[f.id];
    command?.step();
    const grabbing = f.grabTicks > 0;
    if (this.lastGrabbing[f.id] && !grabbing) command?.drop();
    this.lastGrabbing[f.id] = grabbing;
    if (!move?.grab) {
      this.commandMissed[f.id] = false;
      return;
    }
    const missAt = move.startup + move.active + 1;
    if (moveFrame(f) < missAt) {
      this.commandMissed[f.id] = false;
    } else if (f.moveHits === 0 && !this.commandMissed[f.id]) {
      this.commandMissed[f.id] = true;
      if (combo.missSound) playSfx(this, combo.missSound);
    }
  }

  /** Voz da provocação que sai no meio dela (`taunt.voiceAt` da ficha), a cada tick. */
  private lateTauntVoices(): void {
    for (const f of this.state.fighters) {
      const taunt = characterOfFighter(f).taunt;
      if (f.state === 'taunt' && taunt.voiceAt > 0 && f.stateTicks === taunt.voiceAt) {
        playVoice(this, taunt.sound, taunt.text);
      }
    }
  }

  /** Provocação: balão com o bordão (a voz sai do evento TAUNT ou no `voiceAt`). */
  private updateTaunts(alpha: number): void {
    for (const f of this.state.fighters) {
      const bubble = this.bubbles[f.id];
      if (!bubble) continue;
      const taunting = f.state === 'taunt';
      const c = characterOfFighter(f);
      if (taunting && this.lastStates[f.id] !== 'taunt') {
        bubble.setText(c.taunt.text);
      }
      this.lastStates[f.id] = f.state;
      bubble.setVisible(taunting && c.taunt.bubble && f.stateTicks >= c.taunt.voiceAt);
      if (taunting) {
        const r = this.renderRect(f, alpha);
        const top = r.y + r.h - (this.views[f.id]?.height ?? r.h);
        bubble.setPosition(r.x + r.w / 2, top - 24);
      }
    }
  }

  private cameraTarget(alpha: number): { x: number; y: number; zoom: number } {
    const stage = getStage(this.state.stageId);
    const b = stage.blastZone;
    const bounds = cameraBounds({ x: toPx(b.x), y: toPx(b.y), w: toPx(b.w), h: toPx(b.h) });
    const focused = this.focus !== null ? this.state.fighters[this.focus] : undefined;
    if (focused && focused.state !== 'ko') {
      return frameTargets(
        [this.renderRect(focused, alpha)],
        VIEW.width,
        VIEW.height,
        FOCUS_CAMERA,
        bounds,
      );
    }
    const rects = this.state.fighters
      .filter((f) => f.state !== 'ko' && !isVanished(f))
      .map((f) => this.renderRect(f, alpha));
    return frameTargets(
      rects.length > 0 ? rects : [stageFrame(stage)],
      VIEW.width,
      VIEW.height,
      FIGHT_CAMERA,
      bounds,
    );
  }

  private updateCamera(alpha: number, delta: number): void {
    const cam = this.cameras.main;
    const target = this.cameraTarget(alpha);
    const rate = this.focus !== null ? FOCUS_CAMERA_RATE : CAMERA_RATE;
    const c = this.camPos;
    c.zoom = smooth(c.zoom, target.zoom, rate, delta);
    c.x = smooth(c.x, target.x, rate, delta);
    c.y = smooth(c.y, target.y, rate, delta);
    // o tremor vem em px de tela: divide pelo zoom para virar px de mundo
    const offset = this.shake.update(delta);
    const x = c.x + offset.x / c.zoom;
    const y = c.y + offset.y / c.zoom;
    cam.setZoom(c.zoom * RENDER_SCALE);
    cam.centerOn(x, y);
    this.stageView.update({
      x,
      y,
      zoom: c.zoom,
      width: VIEW.width,
      height: VIEW.height,
    });
  }
}

/** Projétil sem arte: elipse na cor secundária de quem soltou. */
function drawEllipseProjectile(
  g: Phaser.GameObjects.Graphics,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  g.fillStyle(0xffffff, 1);
  g.fillEllipse(x + w / 2, y + h / 2, w, h);
  g.lineStyle(2, 0x5a2d0c, 1);
  g.strokeEllipse(x + w / 2, y + h / 2, w, h);
}

/** Caixa do sim (subpx) em px de mundo, deslocada pela interpolação. */
function toRect(b: Box, dx: number, dy: number): Rect {
  return { x: toPx(b.x) + dx, y: toPx(b.y) + dy, w: toPx(b.w), h: toPx(b.h) };
}

/** Um item sorteado da lista (efeitos: não precisa ser determinístico). */
function pick(list: readonly string[]): string {
  return list[Math.floor(Math.random() * list.length)] ?? '';
}

/** Contorno da linha de mira (a tinta do contorno dos personagens). */
const AIM_INK = 0x2b1a22;

/** Frame do especial em que a mira começa (fração `from` do startup). */
function aimStart(move: MoveDef, aim: NonNullable<CharacterFx['aim']>): number {
  return Math.max(1, Math.round(move.startup * aim.from));
}

/**
 * Onde o projétil do saque nasce (px de mundo), com o lutador desenhado em `r`: a
 * mesma conta do `spawnProjectile` do sim, a partir do centro do corpo.
 */
function serveSpawn(
  f: Fighter,
  shot: NonNullable<MoveDef['projectile']>,
  r: Rect,
): { x: number; y: number } {
  return {
    x: r.x + r.w / 2 + f.facing * toPx(shot.offsetX),
    y: r.y + r.h / 2 + toPx(shot.offsetY),
  };
}
