import"./appkit-KFHIJI4X.js";import"./appkit-VWVV5JLL.js";import"./appkit-JR45R7YQ.js";import"./appkit-6UT4GHVS.js";import"./appkit-NDT2IEQW.js";import"./appkit-GL7H7KIJ.js";import"./appkit-SV2INTZQ.js";import{L as c,O as m,U as a,ca as p}from"./appkit-P23B5HUO.js";import"./appkit-DUZ3IIYJ.js";import"./appkit-D7DMZ2L3.js";import"./appkit-JNZ27T3A.js";import"./appkit-JV6BFNDF.js";import"./appkit-AYWSFBSO.js";import"./appkit-YXF66IKE.js";import"./appkit-BFF6T5YQ.js";var w=c`
  :host > wui-flex:first-child {
    height: 500px;
    overflow-y: auto;
    overflow-x: hidden;
    scrollbar-width: none;
  }

  :host > wui-flex:first-child::-webkit-scrollbar {
    display: none;
  }
`;var u=function(o,e,i,r){var l=arguments.length,t=l<3?e:r===null?r=Object.getOwnPropertyDescriptor(e,i):r,n;if(typeof Reflect=="object"&&typeof Reflect.decorate=="function")t=Reflect.decorate(o,e,i,r);else for(var f=o.length-1;f>=0;f--)(n=o[f])&&(t=(l<3?n(t):l>3?n(e,i,t):n(e,i))||t);return l>3&&t&&Object.defineProperty(e,i,t),t},s=class extends a{render(){return m`
      <wui-flex flexDirection="column" .padding=${["0","3","3","3"]} gap="3">
        <w3m-activity-list page="activity"></w3m-activity-list>
      </wui-flex>
    `}};s.styles=w;s=u([p("w3m-transactions-view")],s);export{s as W3mTransactionsView};
