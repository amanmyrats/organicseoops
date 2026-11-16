from django.urls import path

from .meta_views import (meta_disconnect, meta_insights, meta_oauth_callback, meta_oauth_start, meta_overview,
                         meta_schedule_action, meta_schedules, meta_select_page)

from .site_api_views import site_api_overview, site_api_preview, site_api_publications, site_api_reconcile, site_api_validate
from .views import (wordpress_connect, wordpress_disconnect, wordpress_mode, wordpress_overview, wordpress_preview,
                    wordpress_publications, wordpress_reconcile)

urlpatterns = [
    path("organizations/<int:organization_id>/projects/<int:project_id>/wordpress/", wordpress_overview, name="wordpress-overview"),
    path("organizations/<int:organization_id>/projects/<int:project_id>/wordpress/connect/", wordpress_connect, name="wordpress-connect"),
    path("organizations/<int:organization_id>/projects/<int:project_id>/wordpress/connections/<int:connection_id>/disconnect/", wordpress_disconnect, name="wordpress-disconnect"),
    path("organizations/<int:organization_id>/projects/<int:project_id>/wordpress/connections/<int:connection_id>/mode/", wordpress_mode, name="wordpress-mode"),
    path("organizations/<int:organization_id>/projects/<int:project_id>/wordpress/preview/<int:revision_id>/", wordpress_preview, name="wordpress-preview"),
    path("organizations/<int:organization_id>/projects/<int:project_id>/wordpress/publications/", wordpress_publications, name="wordpress-publications"),
    path("organizations/<int:organization_id>/projects/<int:project_id>/wordpress/publications/<int:publication_id>/reconcile/", wordpress_reconcile, name="wordpress-reconcile"),
    path("organizations/<int:organization_id>/projects/<int:project_id>/site-api/", site_api_overview, name="site-api-overview"),
    path("organizations/<int:organization_id>/projects/<int:project_id>/site-api/preview/", site_api_preview, name="site-api-preview"),
    path("organizations/<int:organization_id>/projects/<int:project_id>/site-api/validate/", site_api_validate, name="site-api-validate"),
    path("organizations/<int:organization_id>/projects/<int:project_id>/site-api/publications/", site_api_publications, name="site-api-publications"),
    path("organizations/<int:organization_id>/projects/<int:project_id>/site-api/publications/<int:publication_id>/reconcile/", site_api_reconcile, name="site-api-reconcile"),
    path("publishing/meta/oauth/callback/", meta_oauth_callback, name="meta-oauth-callback"),
    path("organizations/<int:organization_id>/projects/<int:project_id>/meta/", meta_overview, name="meta-overview"),
    path("organizations/<int:organization_id>/projects/<int:project_id>/meta/oauth/start/", meta_oauth_start, name="meta-oauth-start"),
    path("organizations/<int:organization_id>/projects/<int:project_id>/meta/connections/<int:connection_id>/select/", meta_select_page, name="meta-select-page"),
    path("organizations/<int:organization_id>/projects/<int:project_id>/meta/connections/<int:connection_id>/disconnect/", meta_disconnect, name="meta-disconnect"),
    path("organizations/<int:organization_id>/projects/<int:project_id>/meta/schedules/", meta_schedules, name="meta-schedules"),
    path("organizations/<int:organization_id>/projects/<int:project_id>/meta/schedules/<int:schedule_id>/<str:action>/", meta_schedule_action, name="meta-schedule-action"),
    path("organizations/<int:organization_id>/projects/<int:project_id>/meta/insights/", meta_insights, name="meta-insights"),
]
