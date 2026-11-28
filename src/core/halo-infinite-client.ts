import { FetchFunction, defaultFetch } from "../util/fetch-function";
import { HaloCoreEndpoints } from "../endpoints/halo-core-endpoints";
import {
  MapAsset,
  MapModePairAsset,
  PlaylistAsset,
  UgcGameVariantAsset,
} from "../models/halo-infinite/asset";
import { AssetKind } from "../models/halo-infinite/asset-kind";
import { MatchSkill } from "../models/halo-infinite/match-skill";
import { MatchStats } from "../models/halo-infinite/match-stats";
import { MatchType } from "../models/halo-infinite/match-type";
import { PlayerMatchHistory } from "../models/halo-infinite/player-match-history";
import { Playlist } from "../models/halo-infinite/playlist";
import { PlaylistCsrContainer } from "../models/halo-infinite/playlist-csr-container";
import { ServiceRecord } from "../models/halo-infinite/service-record";
import { UserInfo } from "../models/halo-infinite/user-info";
import { GlobalConstants } from "../util/global-contants";
import { SpartanTokenProvider } from "./token-providers/spartan-token-provider";
import { RequestError } from "../util/request-error";
import { MatchesPrivacy } from "../models/halo-infinite/matches-privacy";
import { MedalsMetadataFile } from "../models/halo-infinite/medals-metadata-file";
import {
  ProgressionFileType,
  ProgressionFileTypeMap,
} from "../models/halo-infinite/progression-file";
import { unauthorizedRetryPolicy } from "./request-policy";
import { BanSummary } from "../models/halo-infinite/ban-summary";
import { KeyedExpiryTokenCache } from "../util/keyed-expiry-token-cache";
import { DateTime } from "luxon";
import { wrapPlayerId, unwrapPlayerId } from "../util/xuid";
import { SeasonCalendarContainer } from "../models/halo-infinite/season";
import { Settings } from "../models/halo-infinite/settings";
import { MatchCount } from "../models/halo-infinite/match-count";
import { BanMessage } from "../models/halo-infinite/ban-message";
import { CsrSeasonCalendarContainer } from "../models/halo-infinite/csr-season";
import { Film } from "../models/halo-infinite/film";

export interface ResultContainer<TValue> {
  Id: string;
  ResultCode: 0 | 1;
  Result: TValue;
}

export interface ResultsContainer<TValue> {
  Value: ResultContainer<TValue>[];
}

interface PaginationContainer<TValue> {
  Start: number;
  Count: number;
  ResultCount: number;
  Results: TValue[];
}

export type AssetKindTypeMap = {
  [AssetKind.Map]: MapAsset;
  [AssetKind.UgcGameVariant]: UgcGameVariantAsset;
  [AssetKind.Playlist]: PlaylistAsset;
  [AssetKind.MapModePair]: MapModePairAsset;
};

const assetKindUrlMap = {
  [AssetKind.Map]: "Maps" as const,
  [AssetKind.UgcGameVariant]: "UgcGameVariants" as const,
  [AssetKind.Playlist]: "Playlists" as const,
  [AssetKind.MapModePair]: "MapModePairs" as const,
} satisfies {
  [key in keyof AssetKindTypeMap]: string;
};
export class HaloInfiniteClient {
  private clearanceMap = new Map<
    string,
    {
      FlightConfigurationId: string;
      expiresAt: DateTime;
    }
  >();
  private clearanceCache = new KeyedExpiryTokenCache(
    async () => {
      const { xuid } = await this.getCurrentUser();
      const response = await this.executeRequest(
        `https://${HaloCoreEndpoints.SettingsOrigin}.${
          HaloCoreEndpoints.ServiceDomain
        }/oban/flight-configurations/titles/hi/audiences/retail/players/${wrapPlayerId(
          xuid,
        )}/active`,
        { method: "get" },
        false,
      );
      const {
        FlightConfigurationId,
      }: {
        FlightConfigurationId: string;
      } = await response.json();
      const expiresHeader = response.headers.get("expires");
      return {
        FlightConfigurationId,
        expiresAt: expiresHeader
          ? DateTime.fromHTTP(expiresHeader)
          : DateTime.now().plus({ seconds: 5 }),
      };
    },
    async (spartanToken) => this.clearanceMap.get(spartanToken) ?? null,
  );

  constructor(
    private readonly spartanTokenProvider: SpartanTokenProvider,
    private readonly fetchFn: FetchFunction = defaultFetch,
  ) {}

  protected async executeRequest(
    url: string,
    init: RequestInit,
    skipAuth: boolean,
  ) {
    const failureHandler = unauthorizedRetryPolicy.onFailure(
      async ({ handled }) => {
        if (handled) {
          await this.spartanTokenProvider.clearSpartanToken();
        }
      },
    );
    try {
      return await unauthorizedRetryPolicy.execute(async () => {
        const headers = new Headers(init.headers);
        if (!headers.has("User-Agent")) {
          headers.set("User-Agent", GlobalConstants.HALO_PC_USER_AGENT);
        }
        if (!headers.has("Accept")) {
          headers.set("Accept", "application/json");
        }
        if (!skipAuth) {
          headers.set(
            "x-343-authorization-spartan",
            await this.spartanTokenProvider.getSpartanToken(),
          );
        }

        const response = await this.fetchFn(url, {
          ...init,
          headers,
        });

        if (!response.ok) {
          throw new RequestError(url, response);
        }

        return response;
      });
    } finally {
      failureHandler.dispose();
    }
  }

  protected async executeJsonRequest<T>(
    url: string,
    init: RequestInit,
    skipAuth?: boolean,
  ) {
    const response = await this.executeRequest(url, init, skipAuth ?? false);

    if (response.status >= 200 && response.status < 300) {
      return (await response.json()) as T;
    } else {
      throw new RequestError(url, response);
    }
  }

  protected async executeResultsRequest<T>(
    ...args: Parameters<HaloInfiniteClient["executeJsonRequest"]>
  ) {
    let resultsContainer: ResultsContainer<T>;
    try {
      resultsContainer = await this.executeJsonRequest<ResultsContainer<T>>(
        ...args,
      );
    } catch (e) {
      if (e instanceof RequestError && e.response.status === 404) {
        const contentLength = e.response.headers.get("Content-Length");
        if (contentLength && parseInt(contentLength) > 0) {
          // 404s if even one of the xuids is invalid
          resultsContainer = (await e.response.json()) as ResultsContainer<T>;
        }
      }

      throw e;
    }
    return resultsContainer.Value;
  }

  protected async executePaginationRequest<T>(
    count: number,
    start: number,
    queryParameters: Record<string, string>,
    ...args: Parameters<HaloInfiniteClient["executeJsonRequest"]>
  ) {
    const [url, ...rest] = args;
    const result = await this.executeJsonRequest<PaginationContainer<T>>(
      `${url}?${new URLSearchParams({
        ...queryParameters,
        count: count.toString(),
        start: start.toString(),
      })}`,
      ...rest,
    );

    return result.Results;
  }

  /** Gets playlist Competitive Skill Rank (CSR) for a player or a set of players.
   * @param playlistId - Unique ID for the playlist.
   * @param playerIds - Array of player xuids.
   */
  public getPlaylistCsr(
    playlistId: string,
    playerIds: string[],
    seasonId?: string,
    init?: Omit<RequestInit, "body" | "method">,
  ) {
    const urlParams = new URLSearchParams({
      players: playerIds.map(wrapPlayerId).join(","),
    });
    if (seasonId) {
      urlParams.set("season", seasonId);
    }
    return this.executeResultsRequest<PlaylistCsrContainer>(
      `https://${HaloCoreEndpoints.SkillOrigin}.${HaloCoreEndpoints.ServiceDomain}/hi/playlist/${playlistId}/csrs?${urlParams}`,
      {
        ...init,
        method: "get",
      },
    );
  }

  /** Get gamertag info for a player.
   * @param gamerTag - Gamertag to lookup.
   */
  public getUser(
    gamerTag: string,
    init?: Omit<RequestInit, "body" | "method">,
  ) {
    return this.executeJsonRequest<UserInfo>(
      `https://${HaloCoreEndpoints.Profile}.${HaloCoreEndpoints.ServiceDomain}/users/gt(${gamerTag})`,

      {
        ...init,
        method: "get",
      },
    );
  }

  /** Get gamertag info for several players.
   * @param xuids - Xuids to lookup.
   */
  public getUsers(
    xuids: string[],
    init?: Omit<RequestInit, "body" | "method">,
  ) {
    return this.executeJsonRequest<UserInfo[]>(
      `https://${HaloCoreEndpoints.Profile}.${
        HaloCoreEndpoints.ServiceDomain
      }/users?xuids=${xuids.map((x) => unwrapPlayerId(x)).join(",")}`,
      {
        ...init,
        method: "get",
      },
    );
  }

  /** Get service record for a player.
   * @param gamerTag - Gamertag to lookup.
   */
  public getUserServiceRecord(
    gamerTagOrWrappedXuid: string,
    queryParameters?: { seasonId?: string; playlistAssetId?: string },
    init?: Omit<RequestInit, "body" | "method">,
  ) {
    return this.executeJsonRequest<ServiceRecord>(
      `https://${HaloCoreEndpoints.StatsOrigin}.${
        HaloCoreEndpoints.ServiceDomain
      }/hi/players/${gamerTagOrWrappedXuid}/Matchmade/servicerecord?${new URLSearchParams(
        queryParameters,
      ).toString()}`,
      {
        ...init,
        method: "get",
      },
    );
  }

  /** Get playlist information
   * @param playlistId - Unique ID for the playlist.
   */
  public async getPlaylist(
    playlistId: string,
    init?: Omit<RequestInit, "body" | "method">,
  ) {
    const clearanceToken = await this.clearanceCache.getToken(
      await this.spartanTokenProvider.getSpartanToken(),
    );
    return this.executeJsonRequest<Playlist>(
      `https://${HaloCoreEndpoints.GameCmsOrigin}.${HaloCoreEndpoints.ServiceDomain}/hi/multiplayer/file/playlists/assets/${playlistId}.json`,
      {
        ...init,
        method: "get",
        headers: {
          ...init?.headers,
          "343-clearance": clearanceToken.FlightConfigurationId,
        },
      },
    );
  }

  public getPlayerMatches(
    playerXuid: string,
    type: MatchType = MatchType.All,
    count: number = 25,
    start: number = 0,
    init?: Omit<RequestInit, "body" | "method">,
  ) {
    let params: Record<string, string> = {};
    if (type !== MatchType.All) {
      params.type = type.toString();
    }
    return this.executePaginationRequest<PlayerMatchHistory>(
      count,
      start,
      params,
      `https://${HaloCoreEndpoints.StatsOrigin}.${
        HaloCoreEndpoints.ServiceDomain
      }/hi/players/${wrapPlayerId(playerXuid)}/matches`,
      {
        ...init,
        method: "get",
      },
    );
  }

  public getPlayerMatchCount(
    playerXuid: string,
    init?: Omit<RequestInit, "body" | "method">,
  ) {
    return this.executeJsonRequest<MatchCount>(
      `https://${HaloCoreEndpoints.StatsOrigin}.${
        HaloCoreEndpoints.ServiceDomain
      }/hi/players/${wrapPlayerId(playerXuid)}/matches/count`,
      {
        ...init,
        method: "get",
      },
    );
  }

  public getMatchStats(
    matchId: string,
    init?: Omit<RequestInit, "body" | "method">,
  ) {
    return this.executeJsonRequest<MatchStats>(
      `https://${HaloCoreEndpoints.StatsOrigin}.${HaloCoreEndpoints.ServiceDomain}/hi/matches/${matchId}/stats`,
      {
        ...init,
        method: "get",
      },
    );
  }

  public async getMatchSkill(
    matchId: string,
    playerIds: string[],
    init?: Omit<RequestInit, "body" | "method">,
  ) {
    return await this.executeResultsRequest<MatchSkill>(
      `https://${HaloCoreEndpoints.SkillOrigin}.${
        HaloCoreEndpoints.ServiceDomain
      }/hi/matches/${matchId}/skill?players=${playerIds
        .map(wrapPlayerId)
        .join(",")}`,
      {
        ...init,
        method: "get",
      },
    );
  }

  /** Gets authoring metadata about a specific asset. */
  public getAsset<TAssetType extends keyof AssetKindTypeMap>(
    assetType: TAssetType,
    assetId: string,
    init?: Omit<RequestInit, "body" | "method">,
  ) {
    return this.executeJsonRequest<AssetKindTypeMap[TAssetType]>(
      `https://${HaloCoreEndpoints.DiscoveryOrigin}.${HaloCoreEndpoints.ServiceDomain}/hi/${assetKindUrlMap[assetType]}/${assetId}`,
      {
        ...init,
        method: "get",
      },
    );
  }

  /** Gets metadata related to a concrete version of a specified asset. */
  public getSpecificAssetVersion<TAssetType extends keyof AssetKindTypeMap>(
    assetType: TAssetType,
    assetId: string,
    versionId: string,
    init?: Omit<RequestInit, "body" | "method">,
  ) {
    return this.executeJsonRequest<AssetKindTypeMap[TAssetType]>(
      `https://${HaloCoreEndpoints.DiscoveryOrigin}.${HaloCoreEndpoints.ServiceDomain}/hi/${assetKindUrlMap[assetType]}/${assetId}/versions/${versionId}`,
      {
        ...init,
        headers: {
          Origin: "https://www.halowaypoint.com",
        },
        method: "get",
      },
    );
  }

  // Don't be fooled, the "profile" version of this endpoint is worthless
  public getCurrentUser(
    init?: Omit<RequestInit, "body" | "method">,
  ): Promise<{ xuid: string; notificationsReadDate: string }> {
    return this.executeJsonRequest(
      `https://${HaloCoreEndpoints.CommsOrigin}.${HaloCoreEndpoints.ServiceDomain}/users/me`,
      {
        ...init,
        method: "get",
      },
    );
  }

  public getMatchesPrivacy(
    playerXuid: string,
    init?: Omit<RequestInit, "body" | "method">,
  ): Promise<MatchesPrivacy> {
    return this.executeJsonRequest(
      `https://${HaloCoreEndpoints.StatsOrigin}.${
        HaloCoreEndpoints.ServiceDomain
      }/hi/players/${wrapPlayerId(playerXuid)}/matches-privacy`,
      {
        ...init,
        method: "get",
      },
    );
  }

  public updateMatchesPrivacy(
    playerXuid: string,
    matchesPrivacy: MatchesPrivacy,
    init?: Omit<RequestInit, "body" | "method">,
  ): Promise<MatchesPrivacy> {
    const headers = new Headers(init?.headers);
    headers.set("Content-Type", "application/json");
    return this.executeJsonRequest(
      `https://${HaloCoreEndpoints.StatsOrigin}.${
        HaloCoreEndpoints.ServiceDomain
      }/hi/players/${wrapPlayerId(playerXuid)}/matches-privacy`,
      {
        ...init,
        method: "put",
        headers,
        body: JSON.stringify({ matchesPrivacy }),
      },
    );
  }

  public getProgressionFile<TFileType extends ProgressionFileType>(
    filename: `${TFileType}/${string}.json`,
    init?: Omit<RequestInit, "body" | "method">,
  ): Promise<ProgressionFileTypeMap[TFileType]> {
    return this.executeJsonRequest(
      `https://${HaloCoreEndpoints.GameCmsOrigin}.${HaloCoreEndpoints.ServiceDomain}/hi/Progression/file/${filename}`,
      {
        ...init,
        method: "get",
      },
    );
  }

  public getMedalsMetadataFile(
    init?: Omit<RequestInit, "body" | "method">,
  ): Promise<MedalsMetadataFile> {
    return this.executeJsonRequest(
      `https://${HaloCoreEndpoints.GameCmsOrigin}.${HaloCoreEndpoints.ServiceDomain}/hi/Waypoint/file/medals/metadata.json`,
      {
        ...init,
        method: "get",
      },
    );
  }

  public getBanSummary(
    xuids: string[],
    init?: Omit<RequestInit, "body" | "method">,
  ): Promise<BanSummary> {
    return this.executeJsonRequest(
      `https://${HaloCoreEndpoints.BanProcessorOrigin}.${
        HaloCoreEndpoints.ServiceDomain
      }/hi/bansummary?targets=${xuids.map(wrapPlayerId).join(",")}`,
      {
        ...init,
        method: "get",
      },
    );
  }

  public getBanMessage(
    banPath: string,
    init?: Omit<RequestInit, "body" | "method">,
  ): Promise<BanMessage> {
    return this.executeJsonRequest(
      `https://${HaloCoreEndpoints.GameCmsOrigin}.${HaloCoreEndpoints.ServiceDomain}/hi/banning/file/${banPath}`,
      {
        ...init,
        method: "get",
      },
    );
  }

  public getSeasonCalendar(
    init?: Omit<RequestInit, "body" | "method">,
  ): Promise<SeasonCalendarContainer> {
    return this.executeJsonRequest(
      `https://${HaloCoreEndpoints.GameCmsOrigin}.${HaloCoreEndpoints.ServiceDomain}/hi/progression/file/calendars/seasons/seasoncalendar.json`,
      {
        ...init,
        method: "get",
      },
    );
  }

  public getCsrSeasonCalendar(
    init?: Omit<RequestInit, "body" | "method">,
  ): Promise<CsrSeasonCalendarContainer> {
    return this.executeJsonRequest(
      `https://${HaloCoreEndpoints.GameCmsOrigin}.${HaloCoreEndpoints.ServiceDomain}/hi/Progression/file/Csr/Calendars/CsrSeasonCalendar.json`,
      {
        ...init,
        method: "get",
      },
    );
  }

  public getSettings(
    init?: Omit<RequestInit, "body" | "method">,
  ): Promise<Settings> {
    return this.executeJsonRequest(
      `https://${HaloCoreEndpoints.SettingsOrigin}.${HaloCoreEndpoints.ServiceDomain}/settings/hipc/e2a0a7c6-6efe-42af-9283-c2ab73250c48`,
      {
        ...init,
        method: "get",
      },
      true,
    );
  }

  public spectateMatch(
    matchId: string,
    init?: Omit<RequestInit, "body" | "method">,
  ): Promise<Film> {
    return this.executeJsonRequest(
      `https://${HaloCoreEndpoints.DiscoveryOrigin}.${HaloCoreEndpoints.ServiceDomain}/hi/films/matches/${matchId}/spectate`,
      {
        ...init,
        method: "get",
      },
    );
  }

  public async getFilmChunk(
    blobStoragePathPrefix: string,
    fileRelativePath: string,
    init?: Omit<RequestInit, "body" | "method">,
  ): Promise<ArrayBuffer> {
    const response = await this.executeRequest(
      `${blobStoragePathPrefix}${fileRelativePath}`,
      {
        ...init,
        method: "get",
      },
      false,
    );

    if (response.status >= 200 && response.status < 300) {
      // Response is an octet-stream (binary data)
      return response.arrayBuffer();
    } else {
      throw new RequestError(
        `${blobStoragePathPrefix}${fileRelativePath}`,
        response,
      );
    }
  }
}
