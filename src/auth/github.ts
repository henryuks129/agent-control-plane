import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Store } from '../storage/db.js';
import { decryptSecret, encryptSecret } from '../security/secrets.js';

export interface GithubAuthConfig { clientId:string; clientSecret:string; callbackUrl:string; encryptionKey:string; }
export interface GithubRepository { id:string; fullName:string; htmlUrl:string; defaultBranch:string; private:boolean; }
type Fetcher=typeof fetch;

export function githubAuthConfig(env:NodeJS.ProcessEnv=process.env):GithubAuthConfig|undefined {
  const {GITHUB_OAUTH_CLIENT_ID:clientId,GITHUB_OAUTH_CLIENT_SECRET:clientSecret,GITHUB_OAUTH_CALLBACK_URL:callbackUrl,ACP_SECRET_ENCRYPTION_KEY:encryptionKey}=env;
  return clientId&&clientSecret&&callbackUrl&&encryptionKey?{clientId,clientSecret,callbackUrl,encryptionKey}:undefined;
}


// Browsers read "\\" as "/" and drop tabs and line breaks from addresses, so
// "/\\evil.example" leaves the site. Only a plain path on this site is kept.
function safeReturnPath(value:string) { return /^\/(?![\/\\])/.test(value) && !/[\\\x00-\x1f\x7f]|%5c|%2f%2f/i.test(value); }

function sameValue(expected:string,given:string|undefined) { if(!given) return false; const a=Buffer.from(expected),b=Buffer.from(given); return a.length===b.length&&timingSafeEqual(a,b); }

/**
 * The cookie that binds one sign-in to this browser. Each sign-in gets its
 * own, named from its state, so starting a second one does not replace the
 * first, and finishing one clears only its own.
 */
export function oauthCookieName(state:string,instance:string) { return `acp_oauth_${instance}_${cookieId(state)}`; }
function cookieId(state:string) { return createHash('sha256').update(state).digest('hex').slice(0,16); }


export class GithubAuth {
  constructor(private readonly store:Store,private readonly config:GithubAuthConfig|undefined=githubAuthConfig(),private readonly send:Fetcher=fetch) {}
  enabled() { return Boolean(this.config); }
  begin(returnTo='/app') { if(!this.config) throw new Error('GitHub sign-in is not configured'); if(!safeReturnPath(returnTo)) throw new Error('Invalid return path'); const state=randomBytes(32).toString('base64url'); const createdAt=new Date().toISOString(); this.store.saveOAuthState({state,returnTo,createdAt,expiresAt:new Date(Date.now()+10*60_000).toISOString(),cookieId:cookieId(state)}); const target=new URL('https://github.com/login/oauth/authorize'); target.searchParams.set('client_id',this.config.clientId); target.searchParams.set('redirect_uri',this.config.callbackUrl); target.searchParams.set('scope','read:user user:email'); target.searchParams.set('state',state); return target.toString(); }
  /**
   * What the browser that began a sign-in holds in its cookie, so a callback
   * link made by someone else signs no one in as them. It is a keyed hash of
   * the state, not the state: the cookie also reaches other programs on this
   * host, and the state alone would let one of them finish the sign-in.
   */
  browserProof(state:string) { if(!this.config) throw new Error('GitHub sign-in is not configured'); return createHmac('sha256',this.config.encryptionKey).update(`acp-oauth-browser\n${state}`).digest('base64url'); }
  /**
   * Over HTTPS the cookie is a __Host- cookie: browsers then refuse one set by
   * a sibling site for the parent domain, which could otherwise plant its own
   * binding. Such a cookie must be Secure and on Path=/, with no Domain.
   * Over plain HTTP browsers keep no Secure cookie, so the plain name stays.
   */
  private secureCookie() { return /^https:/i.test(this.config?.callbackUrl ?? ''); }
  cookiePrefix() { return `${this.secureCookie()?'__Host-':''}acp_oauth_${this.cookieTag()}_`; }
  cookieName(state:string) { return `${this.secureCookie()?'__Host-':''}${oauthCookieName(state,this.cookieTag())}`; }
  cookieAttributes() { return this.secureCookie()?'HttpOnly; SameSite=Lax; Path=/; Secure':`HttpOnly; SameSite=Lax; Path=/auth/github${process.env.NODE_ENV==='production'?'; Secure':''}`; }
  /**
   * Whether a cookie this browser sent belongs to a sign-in still waiting.
   * Looked up by the id in its name, so a start never reads other browsers'
   * sign-ins and none of them can run out of room.
   */
  bindingLive(name:string) { const prefix=this.cookiePrefix(); return name.startsWith(prefix)&&this.store.oauthCookiePending(name.slice(prefix.length)); }
  async complete(code:string,state:string,browserProof:string|undefined) { if(!this.config) throw new Error('GitHub sign-in is not configured'); if(!code) throw new Error('GitHub did not return an authorization code'); // Checked before the state is used up, so a refused callback does not stop the browser that began the sign-in from finishing it.
    if(!sameValue(this.browserProof(state),browserProof)) throw new Error('This GitHub sign-in was started in another browser; please sign in again'); const request=this.store.consumeOAuthState(state); if(!request) throw new Error('GitHub sign-in session expired; please try again'); const tokenResponse=await this.send('https://github.com/login/oauth/access_token',{method:'POST',headers:{Accept:'application/json','content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:this.config.clientId,client_secret:this.config.clientSecret,code,redirect_uri:this.config.callbackUrl}).toString()}); if(!tokenResponse.ok) throw new Error('GitHub token exchange failed'); const token=await tokenResponse.json() as {access_token?:string}; if(!token.access_token) throw new Error('GitHub did not provide an access token'); const profileResponse=await this.send('https://api.github.com/user',{headers:{Accept:'application/vnd.github+json',Authorization:`Bearer ${token.access_token}`}}); if(!profileResponse.ok) throw new Error('GitHub profile lookup failed'); const profile=await profileResponse.json() as {id:number;login:string;email?:string|null}; const createdAt=new Date().toISOString(); const id=randomUUID(); this.store.saveUserSession({id,provider:'github',providerUserId:String(profile.id),login:profile.login,email:profile.email??undefined,accessTokenCiphertext:encryptSecret(token.access_token,this.config.encryptionKey),createdAt,expiresAt:new Date(Date.now()+8*60*60_000).toISOString()}); return {id,returnTo:request.returnTo}; }
  /** Whether a sign-in with this state is still waiting for its callback. */
  pending(state:string) { return this.store.oauthStatePending(state); }
  /**
   * Tells this ACP's sign-in cookies from another's. Browsers share cookies
   * across ports, so two ACPs on one host see each other's; each counts and
   * clears only its own. The database's instance id survives a copy of the
   * database, so the callback address is mixed in too: two ACPs that share
   * it could not both finish a sign-in anyway, since GitHub returns to one.
   */
  cookieTag() { return createHash('sha256').update(`${this.store.instanceId()}\n${this.config?.callbackUrl ?? ''}`).digest('hex').slice(0,16); }
  publicSession(id:string|undefined) { const session=id?this.store.userSession(id):undefined; return session?{authenticated:true,provider:session.provider,login:session.login,email:session.email,expiresAt:session.expiresAt}:{authenticated:false}; }
  async repositories(id:string|undefined):Promise<GithubRepository[]> { if(!this.config) throw new Error('GitHub sign-in is not configured'); const session=id?this.store.userSession(id):undefined; if(!session) throw new Error('Sign in with GitHub first'); const accessToken=decryptSecret(session.accessTokenCiphertext,this.config.encryptionKey); const response=await this.send('https://api.github.com/user/repos?visibility=public&per_page=100&sort=updated',{headers:{Accept:'application/vnd.github+json',Authorization:`Bearer ${accessToken}`}}); if(!response.ok) throw new Error('GitHub repository list failed'); return (await response.json() as Array<{id:number;full_name:string;html_url:string;default_branch:string;private:boolean}>).map(repo=>({id:String(repo.id),fullName:repo.full_name,htmlUrl:repo.html_url,defaultBranch:repo.default_branch,private:repo.private})); }
  logout(id:string|undefined) { if(id) this.store.deleteUserSession(id); }
}
