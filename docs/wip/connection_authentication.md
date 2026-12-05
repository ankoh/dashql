# Connection Authentication

Connections that reach the same server as the same user share one **authentication**: they connect and disconnect
together, and an OAuth flow runs once for them with one token. What differs between them, e.g. the databases that a
Hyper connection attaches, is their **scope**: it only shapes the queries and the catalog. Connecting one connection
connects every connection of its authentication.

## Status

| Part | Status |
|------|--------|
| The authentication of the params, per connector (`Connector::authentication`, `connections::authentication`) | done |
| The credentials of a login shared by the channels of an authentication (`SalesforceCredentials`, `TrinoCredentials`) | done |
| A setup takes the credentials of an online connection of its authentication, no OAuth flow | done |
| Connecting one connection connects the others, disconnecting one disconnects them | done |
| The settings name the connections that share the login (`connectionsOfAuthentication`) | done |

## Why

A connection holds its channel, its OAuth flow and its tokens (in the details of the connection, in memory only,
`design/oauth_salesforce.md`). Without a shared authentication, two connections to one Hyper server that attach
different databases would log in twice, and a Salesforce org connected for two Database.com databases would ask for the
OAuth consent twice, though part of the params never reaches the channel, they go into every query.

The merge of duplicate connections compares all the params but the secrets (`connection_params_share_equal`), so these
connections are rightly no duplicates: they have catalogs of their own and share only the authentication.

## Authentication and scope

Each connector splits its params, a method of the `Connector` trait (`connections/connector.rs`):

| Connector | Authentication: who and where | Scope: what the queries see |
|-----------|---------------------|-----------------------------|
| Hyper | `protocol`, `endpoint`, `tls`, `metadata` (the headers of every request, they can carry credentials) | `attachedDatabases`, `queryParameters`: both are part of every query request (`hyper/channel.rs`) |
| Trino | `endpoint`, `auth` (user, OAuth client) | `defaultCatalog`, `defaultSchema`, `catalogs`: headers and catalog loads per query |
| Salesforce, Database.com | `instanceUrl`, `appConsumerKey`, `login` | `databaseName` of Database.com: the attached `hyper.cloud:<database>` of every query |

The authentication of a connection is its connector and the params of the connector without the scope, secrets
included: connections share an authentication only if they would authenticate alike. It is derived and never stored: the workbook files, the app manifest and the
merge keep the params of a connection as they are, nothing migrates.

Two connections share an authentication if theirs are equal, with one exception for Salesforce: an empty `login`
matches every login to the same org with the same connected app (`same_authentication`). A login rewrites the `login`
of its connection to the account that the user info resolved, so a new Database.com connection with `login: ""` still
takes the login of the online Data Cloud connection of its org. Two logins that name different users stay apart.

## The runtime

- **Shared credentials, a channel per connection.** The channel of a connection carries its scope, e.g. a Hyper
  channel attaches its databases to every query request, so every connection keeps a channel of its own. What the
  channels of an authentication share are the credentials of the login: `SalesforceCredentials` (the core and the
  Data Cloud token, the connected app that refreshes them) and `TrinoCredentials` (the endpoint, the auth and the
  OAuth access token). A refresh runs once for all of them, a rotating refresh token is never sent twice. A Hyper
  server and basic auth of Trino authenticate with their params, there is nothing to share but the connect.
- **A setup takes the login of its authentication.** The registry finds the other connections of an authentication
  (`authentication_siblings`) and the credentials that an online one of them holds (`shared_credentials`). A setup
  with credentials runs no OAuth flow (`setup_salesforce_with_credentials`, `setup_trino_with_credentials`): it
  refreshes the tokens if they expire soon and takes a channel of its own on them, then checks its health. Credentials
  that no longer refresh run the login again; a log in again (`forceRelogin`) never takes them.
- **Connecting one connects the others.** A setup that succeeded sets up the other connections of the authentication
  that are neither online nor connecting (`set_up_with` of the bindings). They take its credentials and never open a
  login page: a failure is in their view and in the log.
- **A connection keeps what scripts see.** Its scope, its channel, its catalog, its queries, its health and its label
  stay its own; a failed catalog load is an error of the connection alone.
- **Disconnect** of one connection resets the others of its authentication that are online or connecting
  (`reset_with` of the bindings), the others keep their state. A deleted connection leaves the authentication to the
  others.

## The settings

The settings of a connection name the other connections of its authentication below its status: "Shares its login
with ..., they connect and disconnect together" (`useConnectionsOfAuthentication`, which asks the runtime). The form
stays one: a change of the authentication params moves the connection to another authentication, which may already be
online; a change of the scope keeps it and loads the catalog again.

## Considered

Moving the scope out of the connection into the workbook or the scripts, one connection per server and user: the catalog
depends on the scope (the attached databases decide what resolves), so it would still exist once per scope, and the
workbook format would change for little gain.
